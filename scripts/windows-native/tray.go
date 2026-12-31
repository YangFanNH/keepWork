//go:build windows

package main

// Windows 系统托盘图标（由 daemon 以 `keepWork.exe --tray` 拉起并巡检）。
//
// 设计要点：
//   - 常驻的是独立 Go 子进程，而不是启动器主流程：keepWork.exe 启动完宿主后会退出，
//     daemon/watchdog 才是长生命周期服务；托盘挂在 daemon 上，daemon 重启时托盘
//     会短暂失联后自愈（或退出后由新 daemon 重新拉起）。
//   - 纯 Win32 API（隐藏顶层窗口 + Shell_NotifyIconW + TrackPopupMenuEx），不引入
//     第三方 Go 依赖，保持 windows-native 包 `CGO_ENABLED=0 go build` 的现状。
//   - 图标从 exe 资源加载（go-winres 嵌入的图标组），缺失时回退到
//     scripts/assets/keepWork.ico，再回退系统默认图标。
//   - 监听 TaskbarCreated 广播，explorer.exe 重启后自动重新添加图标。
//   - 托盘菜单动作走 daemon 本地 HTTP（/api/console/open、/api/client/activate），
//     复用独立控制台的打开方式与宿主置前逻辑；退出走原生 --stop-lifecycle。

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"
)

const (
	trayIconID = 1

	trayWMNull      = 0x0000
	trayWMClose     = 0x0010
	trayWMLButtonUp = 0x0202
	trayWMRButtonUp = 0x0205
	trayWMApp       = 0x8000

	trayMsgCallback     = trayWMApp + 1
	trayMsgStatusOK     = trayWMApp + 2
	trayMsgDaemonLost   = trayWMApp + 3
	trayMsgQuit         = trayWMApp + 4
	trayMsgExternalQuit = trayWMApp + 5

	trayNIMAdd    = 0x00000000
	trayNIMModify = 0x00000001
	trayNIMDelete = 0x00000002

	trayNIFMessage = 0x00000001
	trayNIFIcon    = 0x00000002
	trayNIFTip     = 0x00000004

	trayMFString    = 0x00000000
	trayMFSeparator = 0x00000800

	trayTPMReturnCmd   = 0x0100
	trayTPMRightButton = 0x0002

	trayCmdOpen     = 1001
	trayCmdActivate = 1002
	trayCmdQuit     = 1004

	traySmCxSmIcon = 49
	traySmCySmIcon = 50

	trayImageIcon        = 1
	trayLoadFromFile     = 0x00000010
	trayLRShared         = 0x00008000
	trayIdiApplication   = 32512
	traySwShowNormal     = 1
	trayErrorClassExists = 1410

	trayExToolWindow = 0x00000080
)

var (
	trayPollInterval      = 5 * time.Second
	trayMaxDaemonFailures = 3

	trayUser32 = syscall.NewLazyDLL("user32.dll")

	trayProcRegisterClassExW       = trayUser32.NewProc("RegisterClassExW")
	trayProcCreateWindowExW        = trayUser32.NewProc("CreateWindowExW")
	trayProcDefWindowProcW         = trayUser32.NewProc("DefWindowProcW")
	trayProcGetMessageW            = trayUser32.NewProc("GetMessageW")
	trayProcTranslateMessage       = trayUser32.NewProc("TranslateMessage")
	trayProcDispatchMessageW       = trayUser32.NewProc("DispatchMessageW")
	trayProcPostMessageW           = trayUser32.NewProc("PostMessageW")
	trayProcPostQuitMessage        = trayUser32.NewProc("PostQuitMessage")
	trayProcDestroyWindow          = trayUser32.NewProc("DestroyWindow")
	trayProcSetForegroundWindow    = trayUser32.NewProc("SetForegroundWindow")
	trayProcCreatePopupMenu        = trayUser32.NewProc("CreatePopupMenu")
	trayProcAppendMenuW            = trayUser32.NewProc("AppendMenuW")
	trayProcTrackPopupMenuEx       = trayUser32.NewProc("TrackPopupMenuEx")
	trayProcDestroyMenu            = trayUser32.NewProc("DestroyMenu")
	trayProcSetMenuDefaultItem     = trayUser32.NewProc("SetMenuDefaultItem")
	trayProcGetCursorPos           = trayUser32.NewProc("GetCursorPos")
	trayProcLoadImageW             = trayUser32.NewProc("LoadImageW")
	trayProcLoadIconW              = trayUser32.NewProc("LoadIconW")
	trayProcRegisterWindowMessageW = trayUser32.NewProc("RegisterWindowMessageW")
	trayProcGetSystemMetrics       = trayUser32.NewProc("GetSystemMetrics")
	trayProcFindWindowW            = trayUser32.NewProc("FindWindowW")
	trayProcEnumWindows            = trayUser32.NewProc("EnumWindows")
	trayProcGetWindowTextW         = trayUser32.NewProc("GetWindowTextW")
	trayProcIsWindowVisible        = trayUser32.NewProc("IsWindowVisible")
	trayProcGetWindowThreadProcID  = trayUser32.NewProc("GetWindowThreadProcessId")
	trayProcShellNotifyIconW       = syscall.NewLazyDLL("shell32.dll").NewProc("Shell_NotifyIconW")
	trayProcGetModuleHandleW       = kernel32.NewProc("GetModuleHandleW")
)

type trayWndClassExW struct {
	CbSize        uint32
	Style         uint32
	LpfnWndProc   uintptr
	CbClsExtra    int32
	CbWndExtra    int32
	HInstance     syscall.Handle
	HIcon         syscall.Handle
	HCursor       syscall.Handle
	HbrBackground syscall.Handle
	LpszMenuName  *uint16
	LpszClassName *uint16
	HIconSm       syscall.Handle
}

type trayPoint struct {
	X int32
	Y int32
}

type trayMsg struct {
	HWnd    syscall.Handle
	Message uint32
	WParam  uintptr
	LParam  uintptr
	Time    uint32
	Pt      trayPoint
}

type trayGuid struct {
	Data1 uint32
	Data2 uint16
	Data3 uint16
	Data4 [8]byte
}

// 注意字段顺序/对齐必须与 Win32 NOTIFYICONDATAW 完全一致（amd64 下大小 976）。
// Shell_NotifyIconW 会用 cbSize 校验结构版本，申明结构大小不对会直接返回 FALSE。
type trayNotifyIconDataW struct {
	CbSize           uint32
	HWnd             syscall.Handle
	UID              uint32
	UFlags           uint32
	UCallbackMessage uint32
	HIcon            syscall.Handle
	SzTip            [128]uint16
	DwState          uint32
	DwStateMask      uint32
	SzInfo           [256]uint16
	UVersion         uint32
	SzInfoTitle      [64]uint16
	DwInfoFlags      uint32
	GuidItem         trayGuid
	HBalloonIcon     syscall.Handle
}

type trayUiPortState struct {
	ProfileID string `json:"profileId"`
	Port      int    `json:"port"`
}

type trayStatusPayload struct {
	OK      bool   `json:"ok"`
	Version string `json:"version"`
}

type trayState struct {
	appDir       string
	profile      string
	dataDir      string
	brand        string
	hostName     string
	explicitPort int
	pid          int
	pidFile      string

	hwnd           uintptr
	hIcon          syscall.Handle
	iconAdded      bool
	taskbarCreated uint32

	mu      sync.Mutex
	version string

	lastOpenMu sync.Mutex
	lastOpen   time.Time
	quitting   atomic.Bool
	stopCh     chan struct{}
	stopOnce   sync.Once

	httpClient *http.Client
}

var (
	activeTray     *trayState
	trayWndProcPtr = syscall.NewCallback(trayWindowProc)
)

func trayDefaultPort(profile string) int {
	switch profile {
	case profileAI:
		return 47833
	case profileCodeCN:
		return 47834
	case profileCodeIntl:
		return 47835
	}
	return 47832
}

func validTrayPort(port int) bool {
	return port >= 1024 && port <= 65535
}

func trayUiPortCandidates(profile string) []int {
	base := trayDefaultPort(profile)
	return []int{base, base - 30000, base - 20000, base - 10000}
}

// readTrayUiPort 解析 ui-port.json（与 scripts/ui-port.js 的持久化规则一致）：
// 只接受 profileId 匹配、端口落在该 profile 候选列表内的记录，其余一律视为无效。
func readTrayUiPort(file, profile string) int {
	data, err := os.ReadFile(file)
	if err != nil {
		return 0
	}
	var state trayUiPortState
	if err := json.Unmarshal(data, &state); err != nil {
		return 0
	}
	if state.ProfileID != profile || !validTrayPort(state.Port) {
		return 0
	}
	for _, candidate := range trayUiPortCandidates(profile) {
		if candidate == state.Port {
			return state.Port
		}
	}
	return 0
}

func trayHostName(profile string) string {
	switch profile {
	case profileAI:
		return "WorkBuddy AI"
	case profileCodeCN:
		return "CodeBuddy CN"
	case profileCodeIntl:
		return "CodeBuddy"
	}
	return "WorkBuddy"
}

func trayDefaultTooltip(brand string) string {
	brand = strings.TrimSpace(brand)
	if brand == "" {
		brand = "keepWork"
	}
	return brand
}

func trayVersionedTooltip(brand, version string) string {
	tip := trayDefaultTooltip(brand)
	version = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(version), "v"))
	if version != "" {
		tip += " " + version
	}
	return tip
}

func copyTrayTip(dst []uint16, text string) {
	for i := range dst {
		dst[i] = 0
	}
	units := utf16.Encode([]rune(text))
	if len(units) > len(dst)-1 {
		units = units[:len(dst)-1]
	}
	copy(dst[:], units)
}

func (t *trayState) log(args ...any) {
	if t.dataDir == "" {
		return
	}
	file := filepath.Join(t.dataDir, "tray.log")
	if stat, err := os.Stat(file); err == nil && stat.Size() > 512*1024 {
		_ = os.Remove(file + ".1")
		_ = os.Rename(file, file+".1")
	}
	f, err := os.OpenFile(file, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = fmt.Fprintf(f, "[%s] %s\n", time.Now().Format(time.RFC3339), strings.TrimSpace(fmt.Sprintln(args...)))
}

func (t *trayState) port() int {
	if p := readTrayUiPort(filepath.Join(t.dataDir, "ui-port.json"), t.profile); p > 0 {
		return p
	}
	if validTrayPort(t.explicitPort) {
		return t.explicitPort
	}
	return trayDefaultPort(t.profile)
}

func (t *trayState) readToken() string {
	data, err := os.ReadFile(filepath.Join(t.dataDir, ".api-token"))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

func (t *trayState) statusURL() string {
	return "http://127.0.0.1:" + strconv.Itoa(t.port()) + "/api/status"
}

func (t *trayState) fetchStatus() (trayStatusPayload, bool) {
	var payload trayStatusPayload
	resp, err := t.httpClient.Get(t.statusURL())
	if err != nil {
		return payload, false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return payload, false
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	if err != nil {
		return payload, false
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return payload, false
	}
	return payload, payload.OK
}

func (t *trayState) postDaemon(path string) bool {
	req, err := http.NewRequest(http.MethodPost, "http://127.0.0.1:"+strconv.Itoa(t.port())+path, nil)
	if err != nil {
		t.log("POST "+path+" request error:", err)
		return false
	}
	if token := t.readToken(); token != "" {
		req.Header.Set("X-KeepWork-Token", token)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := t.httpClient.Do(req)
	if err != nil {
		t.log("POST "+path+" failed:", err)
		return false
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if resp.StatusCode != http.StatusOK {
		t.log("POST " + path + " status=" + strconv.Itoa(resp.StatusCode) + " body=" + strings.TrimSpace(string(body)))
		return false
	}
	return true
}

func (t *trayState) tooltipText() string {
	t.mu.Lock()
	version := t.version
	t.mu.Unlock()
	return trayVersionedTooltip(t.brand, version)
}

func (t *trayState) writePidFile() {
	if t.pidFile == "" {
		return
	}
	_ = os.WriteFile(t.pidFile, []byte(strconv.Itoa(t.pid)), 0o600)
}

func (t *trayState) removePidFile() {
	if t.pidFile == "" {
		return
	}
	content, err := os.ReadFile(t.pidFile)
	if err == nil && strings.TrimSpace(string(content)) == strconv.Itoa(t.pid) {
		_ = os.Remove(t.pidFile)
	}
}

func (t *trayState) notifyIcon(message uint32) bool {
	var nid trayNotifyIconDataW
	nid.CbSize = uint32(unsafe.Sizeof(nid))
	nid.HWnd = syscall.Handle(t.hwnd)
	nid.UID = trayIconID
	nid.UFlags = trayNIFMessage | trayNIFIcon | trayNIFTip
	nid.UCallbackMessage = trayMsgCallback
	nid.HIcon = t.hIcon
	copyTrayTip(nid.SzTip[:], t.tooltipText())
	ok, _, _ := trayProcShellNotifyIconW.Call(uintptr(message), uintptr(unsafe.Pointer(&nid)))
	return ok != 0
}

func (t *trayState) showIcon() bool {
	if t.notifyIcon(trayNIMAdd) {
		t.iconAdded = true
		return true
	}
	// TaskbarCreated 或 explorer 重载期间 NIM_ADD 可能早于 shell 就绪，稍等重试一次；
	// 再失败则尝试 MODIFY（图标实际仍在）。
	if t.notifyIcon(trayNIMModify) {
		t.iconAdded = true
		return true
	}
	return false
}

func (t *trayState) updateIcon() {
	if !t.iconAdded {
		t.showIcon()
		return
	}
	t.notifyIcon(trayNIMModify)
}

func (t *trayState) removeIcon() {
	if !t.iconAdded {
		return
	}
	t.notifyIcon(trayNIMDelete)
	t.iconAdded = false
}

func (t *trayState) refreshTooltip() {
	t.updateIcon()
}

func loadTrayIcon(appDir string) syscall.Handle {
	hInst, _, _ := trayProcGetModuleHandleW.Call(0)
	cx, _, _ := trayProcGetSystemMetrics.Call(traySmCxSmIcon)
	cy, _, _ := trayProcGetSystemMetrics.Call(traySmCySmIcon)
	if cx == 0 || cy == 0 {
		cx, cy = 16, 16
	}
	// 1) exe 资源：go-winres 的图标组名 "APP"
	if h, _, _ := trayProcLoadImageW.Call(hInst, uintptr(unsafe.Pointer(utf16Ptr("APP"))), trayImageIcon, cx, cy, trayLRShared); h != 0 {
		return syscall.Handle(h)
	}
	// 2) exe 资源：数字 ID 1（部分构建工具链的默认图标组 ID）
	if h, _, _ := trayProcLoadImageW.Call(hInst, 1, trayImageIcon, cx, cy, trayLRShared); h != 0 {
		return syscall.Handle(h)
	}
	// 3) 随包图标文件
	iconFile := filepath.Join(appDir, "scripts", "assets", "keepWork.ico")
	if _, err := os.Stat(iconFile); err == nil {
		if h, _, _ := trayProcLoadImageW.Call(0, uintptr(unsafe.Pointer(utf16Ptr(iconFile))), trayImageIcon, cx, cy, trayLoadFromFile); h != 0 {
			return syscall.Handle(h)
		}
	}
	// 4) 系统默认图标兜底
	if h, _, _ := trayProcLoadIconW.Call(0, trayIdiApplication); h != 0 {
		return syscall.Handle(h)
	}
	return 0
}

func (t *trayState) showMenu(hwnd uintptr) {
	menu, _, createErr := trayProcCreatePopupMenu.Call()
	if menu == 0 {
		t.log("create popup menu failed:", createErr)
		return
	}
	defer trayProcDestroyMenu.Call(menu)
	appendMenu(menu, trayMFString, trayCmdOpen, "打开面板")
	appendMenu(menu, trayMFString, trayCmdActivate, "打开 "+t.hostName)
	appendMenu(menu, trayMFSeparator, 0, "")
	appendMenu(menu, trayMFString, trayCmdQuit, "关闭 "+t.brand)
	trayProcSetMenuDefaultItem.Call(menu, trayCmdOpen, 0)

	var pt trayPoint
	curOK, _, curErr := trayProcGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	if curOK == 0 {
		t.log("get cursor pos failed:", curErr)
		pt.X, pt.Y = 0, 0
	}
	// 前景窗口 + 菜单后补 WM_NULL，是 TrackPopupMenu 关闭后菜单不消失的官方规避法。
	fgOK, _, fgErr := trayProcSetForegroundWindow.Call(hwnd)
	if fgOK == 0 {
		t.log("set foreground window failed:", fgErr)
	}
	cmd, _, trackErr := trayProcTrackPopupMenuEx.Call(menu,
		uintptr(trayTPMReturnCmd|trayTPMRightButton),
		uintptr(int64(pt.X)), uintptr(int64(pt.Y)), hwnd, 0)
	trayProcPostMessageW.Call(hwnd, trayWMNull, 0, 0)
	if cmd == 0 {
		t.log("menu dismissed without command: cursor=", pt.X, ",", pt.Y, "err=", trackErr)
		return
	}
	t.handleCommand(int(cmd))
}

func appendMenu(menu, flags, id uintptr, label string) {
	var text uintptr
	if label != "" {
		text = uintptr(unsafe.Pointer(utf16Ptr(label)))
	}
	trayProcAppendMenuW.Call(menu, flags, id, text)
}

func (t *trayState) handleCommand(cmd int) {
	switch cmd {
	case trayCmdOpen:
		t.openPanel()
	case trayCmdActivate:
		go func() {
			if !t.postDaemon("/api/client/activate") {
				t.log("activate client failed")
			}
		}()
	case trayCmdQuit:
		t.quit()
	}
}

func (t *trayState) openPanel() {
	t.lastOpenMu.Lock()
	if time.Since(t.lastOpen) < 700*time.Millisecond {
		t.lastOpenMu.Unlock()
		return
	}
	t.lastOpen = time.Now()
	t.lastOpenMu.Unlock()

	go func() {
		if t.postDaemon("/api/console/open") {
			return
		}
		// 回退：daemon 接口不可用时直接请求系统打开控制台页面。
		url := "http://127.0.0.1:" + strconv.Itoa(t.port()) + "/"
		verb := utf16Ptr("open")
		target := utf16Ptr(url)
		procShellExecuteW.Call(0, uintptr(unsafe.Pointer(verb)), uintptr(unsafe.Pointer(target)), 0, 0, traySwShowNormal)
		t.log("open panel via shell fallback:", url)
	}()
}

// 关闭独立控制台窗口（Edge/Chrome --app 窗口，标题为 `<品牌> 控制台`）。
// 托盘菜单「关闭 keepWork」只结束后台生命周期，窗口由浏览器进程承载不会自动退出；
// 这里按精确标题 + 浏览器进程名校验后投递 WM_CLOSE，避免误关普通浏览器窗口。
var (
	trayConsoleCloseTitle string
	trayConsoleCloseHits  int
)

var trayEnumConsoleWindowProc = syscall.NewCallback(func(hwnd, lparam uintptr) uintptr {
	if visible, _, _ := trayProcIsWindowVisible.Call(hwnd); visible == 0 {
		return 1
	}
	var buf [256]uint16
	n, _, _ := trayProcGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n == 0 {
		return 1
	}
	title := strings.TrimSpace(syscall.UTF16ToString(buf[:n]))
	if trayConsoleCloseTitle == "" || !strings.EqualFold(title, trayConsoleCloseTitle) {
		return 1
	}
	var pid uint32
	trayProcGetWindowThreadProcID.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	if pid != 0 {
		// 普通浏览器窗口标题会带 " - Microsoft Edge"/" - Google Chrome" 后缀，精确标题已基本唯一；
		// 再校验一次进程名，进一步避免误关其他应用的同名窗口。
		if path := strings.ToLower(filepath.Base(queryProcessPath(pid))); path != "" && path != "msedge.exe" && path != "chrome.exe" {
			return 1
		}
	}
	trayProcPostMessageW.Call(hwnd, trayWMClose, 0, 0)
	trayConsoleCloseHits++
	return 1
})

func (t *trayState) closeConsoleWindows() {
	trayConsoleCloseTitle = t.brand + " 控制台"
	trayConsoleCloseHits = 0
	trayProcEnumWindows.Call(trayEnumConsoleWindowProc, 0)
	hits := trayConsoleCloseHits
	trayConsoleCloseTitle = ""
	if hits > 0 {
		t.log("quit: closed console windows:", hits)
	}
}

func (t *trayState) quit() {
	if !t.quitting.CompareAndSwap(false, true) {
		return
	}
	go func() {
		exe, err := os.Executable()
		if err != nil {
			t.log("quit: resolve executable failed:", err)
			messageBox(t.brand, "退出 "+t.brand+" 失败："+err.Error(), mbOK|mbIconWarning)
			t.quitting.Store(false)
			return
		}
		// 先关独立控制台窗口，让用户点击「关闭 keepWork」后窗口与托盘一起消失。
		t.closeConsoleWindows()
		args := []string{"--stop-lifecycle", "--profile", t.profile, "--app-dir", t.appDir, "--caller-pid", strconv.Itoa(os.Getpid())}
		cmd := exec.Command(exe, args...)
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		out, runErr := cmd.CombinedOutput()
		if runErr != nil {
			t.log("quit: stop-lifecycle failed:", runErr, strings.TrimSpace(string(out)))
			messageBox(t.brand, "退出 "+t.brand+" 失败："+runErr.Error()+"\n\n可关闭 WorkBuddy 后在任务管理器中结束 keepWork 后台服务。", mbOK|mbIconWarning)
			t.quitting.Store(false)
			return
		}
		t.log("quit: stop-lifecycle ok")
		// stop-lifecycle 期间可能还有新开的控制台窗口，再扫一次。
		t.closeConsoleWindows()
		trayProcPostMessageW.Call(t.hwnd, trayMsgQuit, 0, 0)
	}()
}

func (t *trayState) stopMonitoring() {
	t.stopOnce.Do(func() { close(t.stopCh) })
}

func (t *trayState) monitor() {
	failures := 0
	for {
		select {
		case <-t.stopCh:
			return
		default:
		}
		payload, ok := t.fetchStatus()
		t.writePidFile()
		if ok {
			failures = 0
			if strings.TrimSpace(payload.Version) != "" {
				t.mu.Lock()
				changed := t.version != payload.Version
				t.version = payload.Version
				t.mu.Unlock()
				if changed {
					trayProcPostMessageW.Call(t.hwnd, trayMsgStatusOK, 0, 0)
				}
			}
		} else {
			failures++
			if failures >= trayMaxDaemonFailures {
				t.log("daemon unreachable, exiting tray")
				trayProcPostMessageW.Call(t.hwnd, trayMsgDaemonLost, 0, 0)
				return
			}
		}
		select {
		case <-t.stopCh:
			return
		case <-time.After(trayPollInterval):
		}
	}
}

func (t *trayState) initWindow() error {
	hInst, _, _ := trayProcGetModuleHandleW.Call(0)
	className := utf16Ptr("keepWorkTrayWindow")
	taskbarName := utf16Ptr("TaskbarCreated")
	taskbarMsg, _, _ := trayProcRegisterWindowMessageW.Call(uintptr(unsafe.Pointer(taskbarName)))
	t.taskbarCreated = uint32(taskbarMsg)

	var wc trayWndClassExW
	wc.CbSize = uint32(unsafe.Sizeof(wc))
	wc.LpfnWndProc = trayWndProcPtr
	wc.HInstance = syscall.Handle(hInst)
	wc.LpszClassName = className
	atom, _, regErr := trayProcRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))
	if atom == 0 && !isErrorClassAlreadyExists(regErr) {
		return fmt.Errorf("RegisterClassExW failed: %v", regErr)
	}

	t.hIcon = loadTrayIcon(t.appDir)
	activeTray = t
	hwnd, _, createErr := trayProcCreateWindowExW.Call(
		trayExToolWindow,
		uintptr(unsafe.Pointer(className)),
		uintptr(unsafe.Pointer(utf16Ptr(t.brand))),
		0, 0, 0, 0, 0,
		0, 0,
		hInst,
		0,
	)
	if hwnd == 0 {
		activeTray = nil
		return fmt.Errorf("CreateWindowExW failed: %v", createErr)
	}
	t.hwnd = hwnd
	if !t.showIcon() {
		t.log("add tray icon failed")
	}
	return nil
}

func isErrorClassAlreadyExists(err error) bool {
	if err == nil {
		return false
	}
	if errno, ok := err.(syscall.Errno); ok {
		return uintptr(errno) == trayErrorClassExists
	}
	return false
}

func (t *trayState) messageLoop() {
	var msg trayMsg
	for {
		ret, _, _ := trayProcGetMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(uint32(ret)) <= 0 {
			return
		}
		trayProcTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
		trayProcDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
	}
}

func trayWindowProc(hwnd, msg, wparam, lparam uintptr) uintptr {
	t := activeTray
	if t != nil && t.hwnd != 0 {
		if t.taskbarCreated != 0 && uint32(msg) == t.taskbarCreated {
			// explorer.exe 重启后旧图标句柄失效：清掉标记重新 NIM_ADD。
			t.iconAdded = false
			if !t.showIcon() {
				t.log("re-add tray icon failed")
			}
			return 0
		}
		switch uint32(msg) {
		case trayMsgCallback:
			switch uint32(lparam) {
			case trayWMLButtonUp:
				t.openPanel()
			case trayWMRButtonUp:
				t.showMenu(hwnd)
			}
			return 0
		case trayMsgStatusOK:
			t.refreshTooltip()
			return 0
		case trayMsgExternalQuit:
			// 命令行显式触发（keepWork.exe --tray-quit）时走与托盘菜单「关闭 keepWork」
			// 完全相同的彻底退出流程（含 watchdog/daemon）。关闭控制台窗口不会再调用它：
			// 关窗只是把界面收进托盘，后台继续常驻。
			t.quit()
			return 0
		case trayMsgDaemonLost, trayMsgQuit:
			trayProcDestroyWindow.Call(hwnd)
			return 0
		case trayWMClose:
			trayProcDestroyWindow.Call(hwnd)
			return 0
		case 0x0002: // WM_DESTROY
			trayProcPostQuitMessage.Call(0)
			return 0
		}
	}
	ret, _, _ := trayProcDefWindowProcW.Call(hwnd, msg, wparam, lparam)
	return ret
}

// requestTrayQuit 实现 keepWork.exe --tray-quit：找到当前 profile 的托盘隐藏窗口并
// 投递外部退出消息（由托盘自己执行 --stop-lifecycle 并清理图标/PID 文件，避免硬杀
// 留下托盘残影）。这是命令行显式退出入口，关闭控制台窗口不再调用它；没有运行中的
// 托盘时返回非零。
func requestTrayQuit(appDir, profile string) int {
	title := productName(profile)
	hwnd, _, _ := trayProcFindWindowW.Call(
		uintptr(unsafe.Pointer(utf16Ptr("keepWorkTrayWindow"))),
		uintptr(unsafe.Pointer(utf16Ptr(title))),
	)
	if hwnd == 0 {
		return exitFailure
	}
	ok, _, _ := trayProcPostMessageW.Call(hwnd, trayMsgExternalQuit, 0, 0)
	if ok == 0 {
		return exitFailure
	}
	return 0
}

func runTray(appDir, profile string) int {
	if dir := argumentValue("--app-dir"); dir != "" {
		appDir = dir
	}
	dir, err := dataDir(profile)
	if err != nil {
		return exitFailure
	}
	_ = os.MkdirAll(dir, 0o700)

	t := &trayState{
		appDir:     appDir,
		profile:    profile,
		dataDir:    dir,
		brand:      productName(profile),
		hostName:   trayHostName(profile),
		pid:        os.Getpid(),
		pidFile:    filepath.Join(dir, "tray.pid"),
		stopCh:     make(chan struct{}),
		httpClient: &http.Client{Timeout: 3 * time.Second},
	}
	if parsed, err := strconv.Atoi(strings.TrimSpace(argumentValue("--ui-port"))); err == nil {
		t.explicitPort = parsed
	}

	mutex, alreadyRunning, err := acquireMutex("tray-" + profile)
	if err != nil {
		t.log("create tray mutex failed:", err)
		return exitFailure
	}
	if alreadyRunning {
		return 0
	}
	defer syscall.CloseHandle(mutex)

	// Win32 的窗口与消息队列是「线程亲和」的：隐藏窗口在哪个 OS 线程上创建，
	// 就必须由同一个线程跑 GetMessageW/DispatchMessageW 泵消息。Go 的 goroutine
	// 默认会在不同 OS 线程之间迁移，不锁线程时 initWindow 与 messageLoop 很容易
	// 落到不同线程 —— 图标能显示，但 Shell_NotifyIconW 投递的回调消息（左键/右键）
	// 永远滞留在窗口所属线程的队列里没人取，表现为托盘点击完全失灵且 tray.log
	// 无任何记录。必须把当前 goroutine 钉在创建窗口的 OS 线程上直到消息循环结束。
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	if err := t.initWindow(); err != nil {
		t.log("init tray window failed:", err)
		activeTray = nil
		return exitFailure
	}
	t.writePidFile()
	go t.monitor()
	t.messageLoop()
	t.stopMonitoring()
	t.removeIcon()
	t.removePidFile()
	activeTray = nil
	return 0
}
