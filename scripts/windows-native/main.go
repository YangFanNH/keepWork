//go:build windows

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

const (
	profileCN       = "workbuddy-cn"
	profileAI       = "workbuddy-ai"
	profileCodeCN   = "codebuddy-cn"
	profileCodeIntl = "codebuddy-intl"

	exitFailure           = 4
	exitElevated          = 5
	exitWorkBuddyRunning  = 10
	exitAccessDenied      = 11
	exitIdentityMismatch  = 12
	exitPreserveLifecycle = 13
	exitUsage             = 20
	exitUserCancelled     = 21

	processTerminate               = 0x0001
	processQueryLimitedInformation = 0x1000
	synchronize                    = 0x00100000
	tokenAssignPrimary             = 0x0001
	tokenDuplicate                 = 0x0002
	tokenQuery                     = 0x0008
	tokenElevation                 = 20 // TokenElevation
	tokenElevationType             = 18 // TokenElevationType
	tokenSessionID                 = 12 // TokenSessionId
	logonWithProfile               = 0x00000001
	createUnicodeEnvironment       = 0x00000400
	th32csSnapProcess              = 0x00000002
	maxPath                        = 260
	infinite                       = 0xffffffff
	waitObject0                    = 0
	errorAlreadyExists             = 183
	mbOK                           = 0x00000000
	mbIconWarning                  = 0x00000030
	mbIconError                    = 0x00000010
	mbRetryCancel                  = 0x00000005
	idRetry                        = 4
	mbYesNo                        = 0x00000004
	mbIconQuestion                 = 0x00000020
	mbDefButton2                   = 0x00000100
	idYes                          = 6
)

var (
	kernel32                      = syscall.NewLazyDLL("kernel32.dll")
	advapi32                      = syscall.NewLazyDLL("advapi32.dll")
	userenv                       = syscall.NewLazyDLL("userenv.dll")
	user32                        = syscall.NewLazyDLL("user32.dll")
	versionDLL                    = syscall.NewLazyDLL("version.dll")
	procCreateMutexW              = kernel32.NewProc("CreateMutexW")
	procGetCurrentProcess         = kernel32.NewProc("GetCurrentProcess")
	procOpenProcessToken          = advapi32.NewProc("OpenProcessToken")
	procGetTokenInformation       = advapi32.NewProc("GetTokenInformation")
	procCreateProcessWithTokenW   = advapi32.NewProc("CreateProcessWithTokenW")
	procCreateEnvironmentBlock    = userenv.NewProc("CreateEnvironmentBlock")
	procDestroyEnvironmentBlock   = userenv.NewProc("DestroyEnvironmentBlock")
	procCreateToolhelp32Snapshot  = kernel32.NewProc("CreateToolhelp32Snapshot")
	procProcess32FirstW           = kernel32.NewProc("Process32FirstW")
	procProcess32NextW            = kernel32.NewProc("Process32NextW")
	procOpenProcess               = kernel32.NewProc("OpenProcess")
	procQueryFullProcessImageName = kernel32.NewProc("QueryFullProcessImageNameW")
	procTerminateProcess          = kernel32.NewProc("TerminateProcess")
	procWaitForSingleObject       = kernel32.NewProc("WaitForSingleObject")
	procMessageBoxW               = user32.NewProc("MessageBoxW")
	shell32                       = syscall.NewLazyDLL("shell32.dll")
	procShellExecuteW             = shell32.NewProc("ShellExecuteW")
	procGetShellWindow            = user32.NewProc("GetShellWindow")
	procGetWindowThreadProcessID  = user32.NewProc("GetWindowThreadProcessId")
	procGetFileVersionInfoSizeW   = versionDLL.NewProc("GetFileVersionInfoSizeW")
	procGetFileVersionInfoW       = versionDLL.NewProc("GetFileVersionInfoW")
	procVerQueryValueW            = versionDLL.NewProc("VerQueryValueW")
)

type processEntry32 struct {
	Size              uint32
	Usage             uint32
	ProcessID         uint32
	DefaultHeapID     uintptr
	ModuleID          uint32
	Threads           uint32
	ParentProcessID   uint32
	PriorityClassBase int32
	Flags             uint32
	ExeFile           [maxPath]uint16
}

type processRecord struct {
	PID       uint32 `json:"pid"`
	Name      string `json:"name"`
	Path      string `json:"path,omitempty"`
	ParentPID uint32 `json:"-"`
}

type lockOwner struct {
	PID int `json:"pid"`
}

type workBuddyTarget struct {
	ProfileID    string   `json:"profileId"`
	ClientType   string   `json:"clientType"`
	Binary       string   `json:"binary"`
	Version      string   `json:"version"`
	ProcessName  string   `json:"processName"`
	ProcessNames []string `json:"processNames"`
}

// daemonStatus mirrors the authenticated subset of the daemon /api/status
// payload. Only fields required for capability proof are decoded.
type daemonStatus struct {
	OK        bool   `json:"ok"`
	PID       int    `json:"pid"`
	Privilege string `json:"privilege"`
	DataDir   string `json:"dataDir"`
	AppDir    string `json:"appDir"`
	Profile   struct {
		ID string `json:"id"`
	} `json:"profile"`
}

type vsFixedFileInfo struct {
	Signature        uint32
	StructVersion    uint32
	FileVersionMS    uint32
	FileVersionLS    uint32
	ProductVersionMS uint32
	ProductVersionLS uint32
	FileFlagsMask    uint32
	FileFlags        uint32
	FileOS           uint32
	FileType         uint32
	FileSubtype      uint32
	FileDateMS       uint32
	FileDateLS       uint32
}

func utf16Ptr(value string) *uint16 {
	ptr, err := syscall.UTF16PtrFromString(value)
	if err != nil {
		panic(err)
	}
	return ptr
}

func messageBox(title, message string, flags uintptr) int {
	result, _, _ := procMessageBoxW.Call(0, uintptr(unsafe.Pointer(utf16Ptr(message))), uintptr(unsafe.Pointer(utf16Ptr(title))), flags)
	return int(result)
}

func fileVersion(binary string) string {
	name := utf16Ptr(binary)
	var ignored uint32
	size, _, _ := procGetFileVersionInfoSizeW.Call(uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(&ignored)))
	if size == 0 || size > 16*1024*1024 {
		return ""
	}
	buffer := make([]byte, size)
	ok, _, _ := procGetFileVersionInfoW.Call(
		uintptr(unsafe.Pointer(name)), 0, size, uintptr(unsafe.Pointer(&buffer[0])),
	)
	if ok == 0 {
		return ""
	}
	root := utf16Ptr("\\")
	var fixed *vsFixedFileInfo
	var fixedSize uint32
	ok, _, _ = procVerQueryValueW.Call(
		uintptr(unsafe.Pointer(&buffer[0])), uintptr(unsafe.Pointer(root)),
		uintptr(unsafe.Pointer(&fixed)), uintptr(unsafe.Pointer(&fixedSize)),
	)
	if ok == 0 || fixed == nil || fixedSize < uint32(unsafe.Sizeof(*fixed)) || fixed.Signature != 0xFEEF04BD {
		return ""
	}
	return fmt.Sprintf("%d.%d.%d.%d",
		fixed.FileVersionMS>>16, fixed.FileVersionMS&0xffff,
		fixed.FileVersionLS>>16, fixed.FileVersionLS&0xffff)
}

func tokenIsElevated(token syscall.Handle) (bool, error) {
	var elevation uint32
	var returned uint32
	result, _, callErr := procGetTokenInformation.Call(
		uintptr(token), tokenElevation, uintptr(unsafe.Pointer(&elevation)), unsafe.Sizeof(elevation), uintptr(unsafe.Pointer(&returned)),
	)
	if result == 0 {
		return false, callErr
	}
	return elevation != 0, nil
}

func isElevated() (bool, error) {
	current, _, _ := procGetCurrentProcess.Call()
	var token syscall.Handle
	result, _, callErr := procOpenProcessToken.Call(current, tokenQuery, uintptr(unsafe.Pointer(&token)))
	if result == 0 {
		return false, callErr
	}
	defer syscall.CloseHandle(token)
	return tokenIsElevated(token)
}

func openDesktopToken(access uint32) (syscall.Handle, error) {
	shellWindow, _, callErr := procGetShellWindow.Call()
	if shellWindow == 0 {
		return 0, fmt.Errorf("cannot find desktop Explorer window: %w", callErr)
	}
	var shellPID uint32
	procGetWindowThreadProcessID.Call(shellWindow, uintptr(unsafe.Pointer(&shellPID)))
	if shellPID == 0 {
		return 0, errors.New("cannot identify desktop Explorer process")
	}
	expectedExplorer := filepath.Join(os.Getenv("SystemRoot"), "explorer.exe")
	if os.Getenv("SystemRoot") == "" || !strings.EqualFold(filepath.Clean(queryProcessPath(shellPID)), filepath.Clean(expectedExplorer)) {
		return 0, errors.New("desktop shell process is not the expected explorer.exe")
	}
	shellProcess, err := openProcess(shellPID, processQueryLimitedInformation)
	if err != nil {
		return 0, fmt.Errorf("cannot open desktop Explorer process: %w", err)
	}
	defer syscall.CloseHandle(shellProcess)
	var shellToken syscall.Handle
	result, _, callErr := procOpenProcessToken.Call(
		uintptr(shellProcess), uintptr(access), uintptr(unsafe.Pointer(&shellToken)),
	)
	if result == 0 {
		return 0, fmt.Errorf("cannot open desktop Explorer token: %w", callErr)
	}
	return shellToken, nil
}

func relaunchWithDesktopToken(appDir string) error {
	shellToken, err := openDesktopToken(tokenAssignPrimary | tokenDuplicate | tokenQuery)
	if err != nil {
		return err
	}
	defer syscall.CloseHandle(shellToken)
	elevated, err := tokenIsElevated(shellToken)
	if err != nil {
		return fmt.Errorf("cannot inspect desktop Explorer token: %w", err)
	}
	if elevated {
		return errDesktopTokenElevated
	}
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	if strings.ContainsAny(executable, "\x00\r\n\"") {
		return errors.New("native launcher path contains invalid characters")
	}
	var environment uintptr
	result, _, callErr := procCreateEnvironmentBlock.Call(
		uintptr(unsafe.Pointer(&environment)), uintptr(shellToken), 0,
	)
	if result == 0 {
		return fmt.Errorf("cannot create desktop user environment: %w", callErr)
	}
	defer procDestroyEnvironmentBlock.Call(environment)
	commandLine := utf16Ptr("\"" + executable + "\" --desktop-shell-relaunch")
	startup := syscall.StartupInfo{Cb: uint32(unsafe.Sizeof(syscall.StartupInfo{}))}
	var processInfo syscall.ProcessInformation
	result, _, callErr = procCreateProcessWithTokenW.Call(
		uintptr(shellToken), logonWithProfile, uintptr(unsafe.Pointer(utf16Ptr(executable))), uintptr(unsafe.Pointer(commandLine)),
		createUnicodeEnvironment, environment, uintptr(unsafe.Pointer(utf16Ptr(appDir))), uintptr(unsafe.Pointer(&startup)), uintptr(unsafe.Pointer(&processInfo)),
	)
	if result == 0 {
		return fmt.Errorf("cannot relaunch with desktop Explorer token: %w", callErr)
	}
	syscall.CloseHandle(processInfo.Thread)
	syscall.CloseHandle(processInfo.Process)
	return nil
}

// Consent is a per-user preference, not a privilege grant. It never creates a
// token: every use rechecks the real desktop and process token before proceeding.
var errDesktopTokenElevated = errors.New("desktop Explorer token is elevated")

// elevatedConsent 是 version 1 的单条记录格式：只保存一个 profile + appDir。
// 读到旧文件时仍按它校验，并在下一次写入时迁移成 version 2 的目录列表。
type elevatedConsent struct {
	Version int    `json:"version"`
	Profile string `json:"profile"`
	AppDir  string `json:"appDir"`
	UserSID string `json:"userSid"`
}

type elevatedConsentEntry struct {
	Profile string `json:"profile"`
	AppDir  string `json:"appDir"`
}

// elevatedConsentStore 是 version 2：同一用户 SID 下按目录集合保存许可，
// 切换仓库目录 / 便携目录时不用重新执行 --accept-elevated-session。
type elevatedConsentStore struct {
	Version int                    `json:"version"`
	UserSID string                 `json:"userSid"`
	Entries []elevatedConsentEntry `json:"entries"`
}

const maxElevatedConsentEntries = 32

// decodeElevatedConsents 返回当前 SID 的有效目录列表。文件损坏、版本未知、
// 或换了用户 SID 一律返回空（fail-closed：不能把别人的许可当自己的）。
func decodeElevatedConsents(data []byte, sid string) []elevatedConsentEntry {
	if sid == "" || len(strings.TrimSpace(string(data))) == 0 {
		return nil
	}
	var probe struct {
		Version int `json:"version"`
	}
	if json.Unmarshal(data, &probe) != nil {
		return nil
	}
	switch probe.Version {
	case 1:
		var legacy elevatedConsent
		if json.Unmarshal(data, &legacy) != nil || legacy.UserSID != sid ||
			legacy.Profile == "" || legacy.AppDir == "" {
			return nil
		}
		return []elevatedConsentEntry{{Profile: legacy.Profile, AppDir: filepath.Clean(legacy.AppDir)}}
	case 2:
		var store elevatedConsentStore
		if json.Unmarshal(data, &store) != nil || store.UserSID != sid {
			return nil
		}
		entries := make([]elevatedConsentEntry, 0, len(store.Entries))
		for _, entry := range store.Entries {
			if entry.Profile == "" || entry.AppDir == "" {
				continue
			}
			entries = append(entries, elevatedConsentEntry{Profile: entry.Profile, AppDir: filepath.Clean(entry.AppDir)})
		}
		return entries
	default:
		return nil
	}
}

func elevatedConsentEntryMatches(entry elevatedConsentEntry, profile, appDir string) bool {
	return entry.Profile == profile && filepath.IsAbs(appDir) &&
		filepath.IsAbs(entry.AppDir) && samePath(entry.AppDir, appDir)
}

// mergeElevatedConsent 把 (profile, appDir) 追加进兼容运行目录列表，返回新的
// version 2 JSON。旧版单条记录会保留并迁移；同目录（大小写/分隔符差异）去重；
// 记录数超过上限时丢弃最旧的条目。
func mergeElevatedConsent(existing []byte, profile, appDir, sid string) ([]byte, error) {
	if sid == "" || profile == "" || !filepath.IsAbs(appDir) {
		return nil, errors.New("invalid elevated consent parameters")
	}
	cleaned := filepath.Clean(appDir)
	entries := decodeElevatedConsents(existing, sid)
	merged := make([]elevatedConsentEntry, 0, len(entries)+1)
	for _, entry := range entries {
		if entry.Profile == profile && samePath(entry.AppDir, cleaned) {
			continue
		}
		merged = append(merged, entry)
	}
	merged = append(merged, elevatedConsentEntry{Profile: profile, AppDir: cleaned})
	if len(merged) > maxElevatedConsentEntries {
		merged = merged[len(merged)-maxElevatedConsentEntries:]
	}
	return json.Marshal(elevatedConsentStore{Version: 2, UserSID: sid, Entries: merged})
}

func tokenDword(token syscall.Handle, kind uint32) (uint32, error) {
	var value, returned uint32
	ok, _, err := procGetTokenInformation.Call(uintptr(token), uintptr(kind),
		uintptr(unsafe.Pointer(&value)), unsafe.Sizeof(value), uintptr(unsafe.Pointer(&returned)))
	if ok == 0 {
		return 0, err
	}
	return value, nil
}

func currentUserSID() (string, error) {
	token, err := syscall.OpenCurrentProcessToken()
	if err != nil {
		return "", err
	}
	defer token.Close()
	user, err := token.GetTokenUser()
	if err != nil {
		return "", err
	}
	return user.User.Sid.String()
}

func verifySameProcessSecurity(handle syscall.Handle) error {
	var target syscall.Token
	if err := syscall.OpenProcessToken(handle, tokenQuery, &target); err != nil {
		return err
	}
	defer target.Close()
	current, err := syscall.OpenCurrentProcessToken()
	if err != nil {
		return err
	}
	defer current.Close()
	targetUser, err := target.GetTokenUser()
	if err != nil {
		return err
	}
	currentUser, err := current.GetTokenUser()
	if err != nil {
		return err
	}
	targetSID, err := targetUser.User.Sid.String()
	if err != nil {
		return err
	}
	currentSID, err := currentUser.User.Sid.String()
	if err != nil {
		return err
	}
	if targetSID != currentSID {
		return errors.New("process belongs to another user")
	}
	targetElevated, err := tokenIsElevated(syscall.Handle(target))
	if err != nil {
		return err
	}
	currentElevated, err := tokenIsElevated(syscall.Handle(current))
	if err != nil {
		return err
	}
	// 权限必须一致，但管理员模式（用户明确授权、提权启动器）允许结束
	// 同一用户、同一会话里普通权限的旧生命周期：这是「标准 → 管理员」
	// 升级迁移的唯一路径。反向（普通进程结束提权进程）仍然拒绝。
	if targetElevated != currentElevated && !(currentElevated && !targetElevated) {
		return errors.New("process privilege or session differs from launcher")
	}
	for _, kind := range []uint32{tokenElevation, tokenSessionID} {
		if kind == tokenElevation {
			continue // 提权差异已在上面按方向校验；会话仍必须一致
		}
		left, err := tokenDword(syscall.Handle(target), kind)
		if err != nil {
			return err
		}
		right, err := tokenDword(syscall.Handle(current), kind)
		if err != nil {
			return err
		}
		if left != right {
			return errors.New("process privilege or session differs from launcher")
		}
	}
	return nil
}

func desktopSessionSupportsElevated() bool {
	current, err := isElevated()
	if err != nil || !current {
		return false
	}
	token, err := openDesktopToken(tokenQuery)
	if err != nil {
		return false
	}
	defer syscall.CloseHandle(token)
	elevated, err := tokenIsElevated(token)
	if err != nil || !elevated {
		return false
	}
	// A manually elevated Explorer with a linked standard token is NOT the
	// built-in Administrator/UAC-disabled case. TokenElevationTypeDefault = 1.
	elevationType, err := tokenDword(token, tokenElevationType)
	if err != nil || elevationType != 1 {
		return false
	}
	shellUser, err := syscall.Token(token).GetTokenUser()
	if err != nil {
		return false
	}
	shellSID, err := shellUser.User.Sid.String()
	if err != nil {
		return false
	}
	currentSID, err := currentUserSID()
	return err == nil && shellSID == currentSID
}

// elevatedSessionEligible 判断当前是否允许进入「提权运行」：既包括桌面本身
// 已提权的兼容运行（UAC 关闭 / 内建 Administrator），也包括用户显式要求的
// 管理员模式（宿主带 RUNASADMIN，或 keepWork 自身被要求以管理员运行）。
func elevatedSessionEligible(appDir string) bool {
	if desktopSessionSupportsElevated() {
		return true
	}
	return hostRequiresElevation(appDir) || selfRequiresElevation(appDir)
}

func elevatedSessionAllowed(profile, appDir string) bool {
	if !elevatedSessionEligible(appDir) || !filepath.IsAbs(appDir) {
		return false
	}
	dir, err := dataDir(profile)
	if err != nil {
		return false
	}
	data, err := os.ReadFile(filepath.Join(dir, "windows-elevated-consent.json"))
	if err != nil {
		return false
	}
	sid, err := currentUserSID()
	if err != nil {
		return false
	}
	for _, entry := range decodeElevatedConsents(data, sid) {
		if elevatedConsentEntryMatches(entry, profile, appDir) {
			return true
		}
	}
	return false
}

func saveElevatedConsent(profile, appDir string) error {
	if !filepath.IsAbs(appDir) || !elevatedSessionEligible(appDir) {
		return errors.New("this installation is not eligible for elevated mode")
	}
	dir, err := dataDir(profile)
	if err != nil {
		return err
	}
	sid, err := currentUserSID()
	if err != nil {
		return err
	}
	consentPath := filepath.Join(dir, "windows-elevated-consent.json")
	existing, _ := os.ReadFile(consentPath)
	data, err := mergeElevatedConsent(existing, profile, appDir, sid)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	// A partial write cannot grant consent: readers require complete valid JSON.
	return os.WriteFile(consentPath, data, 0600)
}

// promptElevatedSessionConsent 在便携包 / 首次运行遇到「桌面无法降权且当前目录
// 未授权」时，用与安装器相同口径的原生风险确认框询问一次；确认由调用方写许可。
func promptElevatedSessionConsent(profile, appDir string) bool {
	name := productName(profile)
	message := fmt.Sprintf(
		"这台电脑的 Windows 桌面本身使用管理员权限，无法自动切换到普通用户权限。常见于关闭 UAC 或使用内建 Administrator 账户的电脑。\n\n"+
			"是否允许 %s 以管理员权限兼容运行？\n\n"+
			"继续后，%s 和由它启动的客户端将以管理员权限运行；客户端中的命令、插件和自动操作也会拥有更高权限，误操作可能影响系统文件和设置。\n\n"+
			"此选择仅保存到当前用户、当前客户端和此目录：\n%s\n\n"+
			"以后同一目录不再询问；恢复普通权限桌面后会自动按普通权限启动。\n\n"+
			"选择“是”继续启动；选择“否”退出。",
		name, name, filepath.Clean(appDir))
	// 默认按钮设为「否」，避免回车误触；高权限运行必须由用户明确确认。
	return messageBox(name, message, mbYesNo|mbIconQuestion|mbDefButton2) == idYes
}

// promptElevatedModeConsent 是「管理员模式」的首次确认框：宿主被设置为以管理员
// 身份运行（RUNASADMIN），或 keepWork 自身被要求以管理员运行。默认按钮为「否」。
func promptElevatedModeConsent(profile, appDir string) bool {
	name := productName(profile)
	message := fmt.Sprintf(
		"检测到需要以管理员权限运行：\n"+
			"  • WorkBuddy 被设置为“以管理员身份运行”（兼容性设置），或\n"+
			"  • keepWork 被要求以管理员身份运行（keepWork.elevated 标记 / --elevated-mode）。\n\n"+
			"是否允许 %s 以管理员权限运行？\n\n"+
			"继续后，%s、它的后台服务以及由它启动的 WorkBuddy 都将以管理员权限运行；\n"+
			"WorkBuddy 中的命令、插件和自动操作也会拥有管理员权限，误操作可能影响系统文件和设置。\n"+
			"（每次启动仍会由 Windows UAC 确认一次。）\n\n"+
			"此选择仅保存到当前用户、当前客户端和此目录：\n%s\n\n"+
			"以后同一目录不再询问。\n\n"+
			"选择“是”继续启动；选择“否”退出。",
		name, name, filepath.Clean(appDir))
	return messageBox(name, message, mbYesNo|mbIconQuestion|mbDefButton2) == idYes
}

// relaunchElevated 用 ShellExecuteW 的 runas 动词重新启动 keepWork.exe（触发 UAC）。
// 返回 nil 表示已成功派发提权实例（当前进程应退出）；否则返回错误供调用方提示。
func relaunchElevated(appDir string) error {
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	if resolved, symErr := filepath.EvalSymlinks(executable); symErr == nil {
		executable = resolved
	}
	if strings.ContainsAny(executable, "\x00\r\n") {
		return errors.New("launcher path contains invalid characters")
	}
	// 只转发「正常启动」需要的参数；helper 专用参数（--request-elevation /
	// --elevation-state / --app-dir 等）绝不能带到提权实例，否则 helperMain 会
	// 命中同名分支并直接退出，提权实例什么都不做。
	args := []string{"--elevated-mode"}
	profileValue := argumentValue("--profile")
	if profileValue != "" {
		if strings.ContainsAny(profileValue, "\x00\r\n") {
			return errors.New("profile argument contains invalid characters")
		}
		args = append(args, "--profile", profileValue)
	}
	for _, arg := range os.Args[1:] {
		if strings.HasPrefix(arg, "--cdp-port=") {
			if strings.ContainsAny(arg, "\x00\r\n") {
				return errors.New("launch argument contains invalid characters")
			}
			args = append(args, arg)
		}
	}
	quoted := make([]string, 0, len(args))
	for _, arg := range args {
		quoted = append(quoted, syscall.EscapeArg(arg))
	}
	params := strings.Join(quoted, " ")
	verb := utf16Ptr("runas")
	file := utf16Ptr(executable)
	var paramPtr *uint16
	if params != "" {
		paramPtr = utf16Ptr(params)
	}
	result, _, callErr := procShellExecuteW.Call(
		0, uintptr(unsafe.Pointer(verb)), uintptr(unsafe.Pointer(file)),
		uintptr(unsafe.Pointer(paramPtr)), uintptr(unsafe.Pointer(utf16Ptr(filepath.Clean(appDir)))), 1,
	)
	// ShellExecuteW 返回值 > 32 才算成功；1223 = 用户在 UAC 里点了「否」。
	if result <= 32 {
		if callErr != nil && callErr != syscall.Errno(0) {
			return fmt.Errorf("无法请求管理员权限: %w", callErr)
		}
		return fmt.Errorf("无法请求管理员权限（ShellExecuteW=%d）", result)
	}
	return nil
}

// processElevation 返回某个 PID 的令牌提权状态：
//   - "elevated"：已提权；
//   - "standard"：明确是普通权限；
//   - "unknown"：打不开进程/令牌或读取失败（常见于普通权限进程探测提权进程：
//     OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION) 能拿到路径，但
//     OpenProcessToken 返回 ERROR_ACCESS_DENIED）。这绝不能当成 standard ——
//     否则「管理员模式下把普通权限宿主升级为提权宿主」会在错误的上下文里被误触发。
func processElevation(pid uint32) string {
	handle, err := openProcess(pid, processQueryLimitedInformation)
	if err != nil {
		return "unknown"
	}
	defer syscall.CloseHandle(handle)
	var token syscall.Handle
	if r, _, _ := procOpenProcessToken.Call(uintptr(handle), tokenQuery, uintptr(unsafe.Pointer(&token))); r == 0 {
		return "unknown"
	}
	defer syscall.CloseHandle(token)
	elevated, err := tokenIsElevated(token)
	if err != nil {
		return "unknown"
	}
	if elevated {
		return "elevated"
	}
	return "standard"
}

// ---------- 管理员模式（elevated mode） ----------
//
// 默认设计要求 keepWork 与宿主以同一权限运行；普通 UAC 桌面上 keepWork 若被
// 提权会主动降回 Explorer 的普通令牌（见 relaunchWithDesktopToken）。
//
// 但有一种正当场景需要「全部管理员」：WorkBuddy 自己被设置了「以管理员身份
// 运行」兼容性标记（RUNASADMIN）或宿主 manifest 要求提权，此时普通权限的
// keepWork 既拉不起宿主（CreateProcess → ERROR_ELEVATION_REQUIRED → Node EACCES
// → 错误码 14），也杀不掉提权后的宿主（错误码 11）。
//
// 管理员模式 = 用户显式要求 keepWork 保持提权运行（opt-in，绝不静默）：
//   - 宿主 exe 带 RUNASADMIN 兼容性层 / 自身带 RUNASADMIN / --elevated-mode /
//     安装目录下的 keepWork.elevated 标记文件，任一成立即视为「请求管理员模式」；
//   - 首次进入由原生风险确认框询问一次（默认按钮「否」），同意后写入
//     windows-elevated-consent.json（与既有提权兼容许可同一份，按目录+用户 SID）；
//   - 未获许可时绝不以管理员继续，也不会把普通权限的 keepWork 留在提权状态。
//
// 与旧「UAC 关闭 / 内建 Administrator 桌面」兼容许可的区别：这里不要求桌面
// Explorer 本身提权，只要求当前进程确实是管理员且用户已确认。

const appCompatLayersKey = `Software\Microsoft\Windows NT\CurrentVersion\AppCompatFlags\Layers`

// regQueryString 读取注册表某个 (key, valueName) 的字符串值；不存在/无权限返回空。
func regQueryString(root syscall.Handle, subkey, valueName string) string {
	var key syscall.Handle
	sub, err := syscall.UTF16PtrFromString(subkey)
	if err != nil {
		return ""
	}
	if err := syscall.RegOpenKeyEx(root, sub, 0, syscall.KEY_READ, &key); err != nil {
		return ""
	}
	defer syscall.RegCloseKey(key)
	name, err := syscall.UTF16PtrFromString(valueName)
	if err != nil {
		return ""
	}
	var valType uint32
	var size uint32
	if err := syscall.RegQueryValueEx(key, name, nil, &valType, nil, &size); err != nil || size == 0 || size > 1<<20 {
		return ""
	}
	if valType != syscall.REG_SZ && valType != syscall.REG_EXPAND_SZ {
		return ""
	}
	buf := make([]byte, size+2)
	if err := syscall.RegQueryValueEx(key, name, nil, &valType, &buf[0], &size); err != nil {
		return ""
	}
	u := make([]uint16, 0, size/2)
	for i := 0; i+1 < len(buf) && i < int(size); i += 2 {
		ch := uint16(buf[i]) | uint16(buf[i+1])<<8
		if ch == 0 {
			break
		}
		u = append(u, ch)
	}
	return syscall.UTF16ToString(u)
}

// compatLayersFor 读取 HKCU/HKLM 的 AppCompatFlags\Layers 中目标 exe 的取值。
// 注：注册表值名就是 exe 的完整路径；KV 层另有 "~ RUNASADMIN" 等标记。
func compatLayersFor(binary string) string {
	if strings.TrimSpace(binary) == "" {
		return ""
	}
	candidates := []string{binary, filepath.Clean(binary)}
	if lower := strings.ToLower(binary); lower != binary {
		candidates = append(candidates, lower)
	}
	seen := map[string]bool{}
	for _, root := range []syscall.Handle{syscall.HKEY_CURRENT_USER, syscall.HKEY_LOCAL_MACHINE} {
		for _, name := range candidates {
			if seen[strings.ToLower(name)] {
				continue
			}
			seen[strings.ToLower(name)] = true
			if value := strings.TrimSpace(regQueryString(root, appCompatLayersKey, name)); value != "" {
				return value
			}
		}
	}
	return ""
}

// layersRequireAdmin 判断 AppCompatFlags\Layers 的值是否要求以管理员运行。
// RUNASADMIN 字样出现在 "~ RUNASADMIN" 或带其他层标志的字符串里。
func layersRequireAdmin(value string) bool {
	upper := strings.ToUpper(strings.TrimSpace(value))
	if upper == "" {
		return false
	}
	// 值形如 "~ RUNASADMIN" / "~ RUNASADMIN WIN7RTM"；RunAsInvoker 是相反的（不要提权）。
	for _, token := range strings.Fields(upper) {
		if token == "RUNASADMIN" {
			return true
		}
	}
	return false
}

// hostRequiresElevation 判断目标宿主的启动入口是否被配置为需要管理员权限。
// 查 AppCompat 层（RUNASADMIN）。若安装的是版本化布局（versions/<ver>/*-app.exe），
// 也检查实际主程序是否带层。只读、无副作用；读不到注册表即视为否（保持普通模式）。
func hostRequiresElevation(appDir string) bool {
	target := configuredTarget(readProfile(appDir))
	if target.Binary == "" {
		return false
	}
	if layersRequireAdmin(compatLayersFor(target.Binary)) {
		return true
	}
	// 5.13+ 版本化布局：stub 会把参数转交 versions/<ver>/<同名>-app.exe，
	// 因此真正的宿主主程序也可能被单独设置兼容性层。
	appName := versionedWorkBuddyAppName(target.Binary)
	if appName == "" {
		return false
	}
	installDir := filepath.Dir(target.Binary)
	entries, err := os.ReadDir(filepath.Join(installDir, "versions"))
	if err != nil {
		return false
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		if layersRequireAdmin(compatLayersFor(filepath.Join(installDir, "versions", entry.Name(), appName))) {
			return true
		}
	}
	return false
}

// selfRequiresElevation 判断 keepWork 自身是否被显式要求管理员模式：
// 支持命令行 --elevated-mode、环境变量请求、自身 RUNASADMIN 层、以及安装目录
// 下的 keepWork.elevated 标记文件（安装器 / 用户明确想「全部管理员」时创建）。
func selfRequiresElevation(appDir string) bool {
	if hasArgument("--elevated-mode") || strings.TrimSpace(os.Getenv("KEEPWORK_ELEVATED_MODE")) == "1" {
		return true
	}
	if exe, err := os.Executable(); err == nil && layersRequireAdmin(compatLayersFor(exe)) {
		return true
	}
	if _, err := os.Stat(filepath.Join(appDir, "keepWork.elevated")); err == nil {
		return true
	}
	return false
}

// hostAlreadyElevated 只用于提示/日志：当前机器上是否已有提权宿主在运行（尽力而为）。

func helperAppDir() string {
	if dir := argumentValue("--app-dir"); dir != "" {
		return dir
	}
	dir, _ := executableDir()
	return dir
}

func acquireMutex(profile string) (syscall.Handle, bool, error) {
	name := "Local\\keepWork-" + profile
	handle, _, callErr := procCreateMutexW.Call(0, 0, uintptr(unsafe.Pointer(utf16Ptr(name))))
	if handle == 0 {
		return 0, false, callErr
	}
	alreadyExists := errors.Is(callErr, syscall.Errno(errorAlreadyExists))
	return syscall.Handle(handle), alreadyExists, nil
}

func executableDir() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	resolved, err := filepath.EvalSymlinks(exe)
	if err == nil {
		exe = resolved
	}
	return filepath.Dir(exe), nil
}

func normalizeProfile(profile string) string {
	switch strings.ToLower(strings.TrimSpace(profile)) {
	case profileAI:
		return profileAI
	case profileCodeCN:
		return profileCodeCN
	case profileCodeIntl:
		return profileCodeIntl
	}
	return profileCN
}

func readProfile(appDir string) string {
	if value := argumentValue("--profile"); value != "" {
		return normalizeProfile(value)
	}
	data, err := os.ReadFile(filepath.Join(appDir, "scripts", "profile-id.txt"))
	if err == nil {
		return normalizeProfile(string(data))
	}
	return profileCN
}

func argumentValue(name string) string {
	for index, arg := range os.Args[1:] {
		if arg == name && index+2 <= len(os.Args[1:]) {
			return os.Args[index+2]
		}
		if strings.HasPrefix(arg, name+"=") {
			return strings.TrimPrefix(arg, name+"=")
		}
	}
	return ""
}

func hasArgument(name string) bool {
	for _, arg := range os.Args[1:] {
		if arg == name {
			return true
		}
	}
	return false
}

func dataDir(profile string) (string, error) {
	root := os.Getenv("APPDATA")
	if root == "" {
		return "", errors.New("APPDATA is not available")
	}
	root = filepath.Join(root, "keepWork")
	if profile != profileCN {
		return filepath.Join(root, "profiles", profile), nil
	}
	return root, nil
}

func productName(profile string) string {
	if profile == profileCodeCN {
		return "CodeDaddy CN"
	}
	if profile == profileCodeIntl {
		return "CodeDaddy"
	}
	if profile == profileAI {
		return "keepWork AI"
	}
	return "keepWork"
}

func configuredTarget(profile string) workBuddyTarget {
	dir, err := dataDir(profile)
	if err != nil {
		return workBuddyTarget{}
	}
	data, err := os.ReadFile(filepath.Join(dir, "workbuddy-target.json"))
	if err != nil {
		return workBuddyTarget{}
	}
	var target workBuddyTarget
	if json.Unmarshal(data, &target) != nil || !strings.EqualFold(target.ProfileID, profile) {
		return workBuddyTarget{}
	}
	configuredBinary := strings.TrimSpace(target.Binary)
	processNames := target.ProcessNames
	if len(processNames) == 0 && strings.TrimSpace(target.ProcessName) != "" {
		processNames = []string{target.ProcessName}
	}
	if !filepath.IsAbs(configuredBinary) || len(processNames) == 0 || len(processNames) > 4 {
		return workBuddyTarget{}
	}
	selectedName := filepath.Base(configuredBinary)
	hasSelectedName := false
	for index, name := range processNames {
		name = strings.TrimSpace(name)
		if name == "" || !strings.EqualFold(name, filepath.Base(name)) || !strings.EqualFold(filepath.Ext(name), ".exe") {
			return workBuddyTarget{}
		}
		processNames[index] = name
		if strings.EqualFold(name, selectedName) {
			hasSelectedName = true
		}
	}
	if !hasSelectedName {
		return workBuddyTarget{}
	}
	target.Binary = filepath.Clean(configuredBinary)
	target.ProcessNames = processNames
	return target
}

func codeBuddyFileNameMatches(profile, binary string) bool {
	name := filepath.Base(binary)
	if profile == profileCodeCN {
		return strings.EqualFold(name, "CodeBuddy CN.exe") || strings.EqualFold(name, "CodeBuddy.exe")
	}
	if profile == profileCodeIntl {
		return strings.EqualFold(name, "CodeBuddy.exe")
	}
	return false
}

func codeBuddyBinaryMatches(profile, binary string) bool {
	if profile != profileCodeCN && profile != profileCodeIntl {
		return true
	}
	if !codeBuddyFileNameMatches(profile, binary) {
		return false
	}
	data, err := os.ReadFile(filepath.Join(filepath.Dir(binary), "resources", "app", "product.json"))
	if err != nil {
		return false
	}
	var product struct {
		ApplicationName string `json:"applicationName"`
	}
	if json.Unmarshal(data, &product) != nil {
		return false
	}
	expected := "buddy"
	if profile == profileCodeCN {
		expected = "buddycn"
	}
	return product.ApplicationName == expected
}

func codeBuddyExplicitBinaryMatches(profile, binary string) bool {
	if profile == profileCodeCN && strings.EqualFold(filepath.Base(binary), "CodeBuddy CN.exe") {
		return true
	}
	return codeBuddyBinaryMatches(profile, binary)
}

func workBuddyImage(profile string) string {
	if profile == profileCodeCN {
		return "CodeBuddy CN.exe"
	}
	if profile == profileCodeIntl {
		return "CodeBuddy.exe"
	}
	if target := configuredTarget(profile); len(target.ProcessNames) > 0 {
		return target.ProcessNames[0]
	}
	if profile == profileAI {
		return "WorkBuddyAI.exe"
	}
	if profile == profileCN {
		return "WorkBuddy.exe"
	}
	return "WorkBuddy.exe"
}

func processNamesForBinary(binary string) []string {
	selected := filepath.Base(binary)
	names := []string{selected}
	stem := strings.TrimSuffix(selected, filepath.Ext(selected))
	lower := strings.ToLower(stem)
	for _, separator := range []string{"-", "_", " "} {
		prefix := "workbuddy" + separator
		if !strings.HasPrefix(lower, prefix) {
			continue
		}
		parts := strings.FieldsFunc(stem[len(prefix):], func(r rune) bool { return r == '-' || r == '_' || r == ' ' })
		suffix := ""
		for _, part := range parts {
			if part != "" {
				suffix += strings.ToUpper(part[:1]) + strings.ToLower(part[1:])
			}
		}
		if suffix != "" {
			names = append(names, "WorkBuddy"+suffix+".exe")
		}
		break
	}
	return names
}

func targetForBinary(profile, binary string) workBuddyTarget {
	binary = strings.TrimSpace(binary)
	if (profile != profileCN && profile != profileAI && profile != profileCodeCN && profile != profileCodeIntl) || !filepath.IsAbs(binary) ||
		!strings.EqualFold(filepath.Ext(binary), ".exe") || strings.ContainsAny(binary, "\r\n") {
		return workBuddyTarget{}
	}
	info, err := os.Stat(binary)
	if err != nil || info.IsDir() {
		return workBuddyTarget{}
	}
	if (profile == profileCodeCN || profile == profileCodeIntl) &&
		!codeBuddyExplicitBinaryMatches(profile, binary) {
		return workBuddyTarget{}
	}
	return workBuddyTarget{ProfileID: profile, Binary: filepath.Clean(binary), ProcessNames: processNamesForBinary(binary)}
}

func enumerateProcesses() ([]processRecord, error) {
	snapshot, _, callErr := procCreateToolhelp32Snapshot.Call(th32csSnapProcess, 0)
	if snapshot == uintptr(syscall.InvalidHandle) {
		return nil, callErr
	}
	defer syscall.CloseHandle(syscall.Handle(snapshot))

	entry := processEntry32{Size: uint32(unsafe.Sizeof(processEntry32{}))}
	result, _, callErr := procProcess32FirstW.Call(snapshot, uintptr(unsafe.Pointer(&entry)))
	if result == 0 {
		return nil, callErr
	}
	var records []processRecord
	for {
		name := syscall.UTF16ToString(entry.ExeFile[:])
		records = append(records, processRecord{
			PID: entry.ProcessID, Name: name, Path: queryProcessPath(entry.ProcessID), ParentPID: entry.ParentProcessID,
		})
		entry.Size = uint32(unsafe.Sizeof(processEntry32{}))
		result, _, _ = procProcess32NextW.Call(snapshot, uintptr(unsafe.Pointer(&entry)))
		if result == 0 {
			break
		}
	}
	return records, nil
}

func openProcess(pid uint32, access uint32) (syscall.Handle, error) {
	handle, _, callErr := procOpenProcess.Call(uintptr(access), 0, uintptr(pid))
	if handle == 0 {
		return 0, callErr
	}
	return syscall.Handle(handle), nil
}

func queryProcessPath(pid uint32) string {
	handle, err := openProcess(pid, processQueryLimitedInformation)
	if err != nil {
		return ""
	}
	defer syscall.CloseHandle(handle)
	buffer := make([]uint16, 32768)
	size := uint32(len(buffer))
	result, _, _ := procQueryFullProcessImageName.Call(
		uintptr(handle), 0, uintptr(unsafe.Pointer(&buffer[0])), uintptr(unsafe.Pointer(&size)),
	)
	if result == 0 || size == 0 {
		return ""
	}
	return syscall.UTF16ToString(buffer[:size])
}

func matchingWorkBuddyProcessesForTarget(profile string, target workBuddyTarget) ([]processRecord, error) {
	records, err := enumerateProcesses()
	if err != nil {
		return nil, err
	}
	expectedNames := []string{workBuddyImage(profile)}
	if len(target.ProcessNames) > 0 {
		expectedNames = target.ProcessNames
	}
	versionedAppName := versionedWorkBuddyAppName(target.Binary)
	if target.Binary == "" {
		// 没有配置 target 时只能按 profile 的主程序名推导；5.13+ 的真实进程
		// 是 <名字>-app.exe，不能只认 stub。
		if app := versionedWorkBuddyAppName(workBuddyImage(profile)); app != "" {
			expectedNames = append(expectedNames, app)
		}
	}
	matched := make([]processRecord, 0)
	for _, record := range records {
		nameMatches := false
		for _, expected := range expectedNames {
			if strings.EqualFold(record.Name, expected) {
				nameMatches = true
				break
			}
		}
		if versionedAppName != "" && strings.EqualFold(record.Name, versionedAppName) {
			nameMatches = true
		}
		pathMatches := target.Binary == ""
		if target.Binary != "" {
			// 安装根的 stub 与 versions/<ver>/<名字>-app.exe 都属于同一安装；
			// 其他安装目录（含另一个 WorkBuddy 副本）保持不匹配，避免误杀。
			pathMatches = workBuddyInstallRoot(target.Binary, record.Path) != "" &&
				strings.EqualFold(filepath.Base(record.Path), record.Name)
		}
		identityMatches := target.Binary != "" || codeBuddyBinaryMatches(profile, record.Path)
		if nameMatches && pathMatches && identityMatches {
			matched = append(matched, record)
		}
	}
	return matched, nil
}

// WorkBuddy 5.13+：安装根的 WorkBuddy.exe 只是 stub，真正的 Electron 主程序是
// versions/<版本>/WorkBuddy-app.exe。两个进程都视为同一安装。
func versionedWorkBuddyAppName(binary string) string {
	if strings.TrimSpace(binary) == "" || !strings.EqualFold(filepath.Ext(binary), ".exe") {
		return ""
	}
	base := filepath.Base(binary)
	return strings.TrimSuffix(base, filepath.Ext(base)) + "-app.exe"
}

// workBuddyInstallRoot 返回进程所属的安装根（stub 所在目录）。只接受两种形态：
//  1. 与 stub 同目录的同名进程；
//  2. <安装根>\versions\<版本>\<stub 同名>-app.exe。
//
// 其他路径一律返回空，调用方据此 fail-closed。
func workBuddyInstallRoot(targetBinary, processPath string) string {
	if strings.TrimSpace(processPath) == "" {
		return ""
	}
	if strings.TrimSpace(targetBinary) == "" {
		// 没有配置 target 时，用进程路径反推安装根：版本化 app 的上一级是
		// versions\<版本>，再上一级才是安装根。
		dir := filepath.Dir(processPath)
		versionsDir := filepath.Dir(dir)
		if strings.EqualFold(filepath.Base(versionsDir), "versions") &&
			strings.HasSuffix(strings.ToLower(filepath.Base(processPath)), "-app.exe") {
			return filepath.Dir(versionsDir)
		}
		return dir
	}
	installDir := filepath.Dir(targetBinary)
	if samePath(filepath.Dir(processPath), installDir) {
		return installDir
	}
	relative, err := filepath.Rel(installDir, processPath)
	if err != nil || filepath.IsAbs(relative) || strings.HasPrefix(relative, "..") {
		return ""
	}
	parts := strings.Split(relative, string(filepath.Separator))
	if len(parts) != 3 || !strings.EqualFold(parts[0], "versions") {
		return ""
	}
	appName := parts[2]
	ext := filepath.Ext(appName)
	if !strings.EqualFold(ext, ".exe") {
		return ""
	}
	stem := strings.TrimSuffix(appName, ext)
	if !strings.HasSuffix(strings.ToLower(stem), "-app") {
		return ""
	}
	expectedStub := stem[:len(stem)-len("-app")] + ".exe"
	if !strings.EqualFold(filepath.Base(targetBinary), expectedStub) {
		return ""
	}
	return installDir
}

func matchingWorkBuddyProcesses(profile string) ([]processRecord, error) {
	return matchingWorkBuddyProcessesForTarget(profile, configuredTarget(profile))
}

func samePath(left, right string) bool {
	return strings.EqualFold(filepath.Clean(left), filepath.Clean(right))
}

func readPID(path string) int {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	pid, _ := strconv.Atoi(strings.TrimSpace(string(data)))
	return pid
}

func readLockPID(path string) int {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	var owner lockOwner
	if json.Unmarshal(data, &owner) != nil {
		return 0
	}
	return owner.PID
}

// A different snapshot name proves a recycled PID is unrelated. A matching or
// unavailable name never authorizes termination or bypasses exact path checks.
func processNameDiffers(actualName, expectedPath string) bool {
	return actualName != "" && expectedPath != "" &&
		!strings.EqualFold(actualName, filepath.Base(expectedPath))
}

func inspectExactProcess(pid int, expectedPath string, label string) (bool, int, error) {
	if pid <= 0 {
		return false, 0, nil
	}
	actual := queryProcessPath(uint32(pid))
	if actual == "" {
		// A process can exit between reading the PID file and querying it.
		handle, err := openProcess(uint32(pid), synchronize)
		if err != nil {
			if errors.Is(err, syscall.Errno(87)) { // ERROR_INVALID_PARAMETER: PID no longer exists.
				return false, 0, nil
			}
			if errors.Is(err, syscall.ERROR_ACCESS_DENIED) {
				records, snapshotErr := enumerateProcesses()
				if snapshotErr != nil {
					return false, exitFailure, fmt.Errorf("PID %d process snapshot failed: %w", pid, snapshotErr)
				}
				present := false
				for _, record := range records {
					if record.PID == uint32(pid) {
						if processNameDiffers(record.Name, expectedPath) {
							return false, 0, nil
						}
						present = true
						break
					}
				}
				if !present {
					return false, 0, nil
				}
				return false, exitAccessDenied, fmt.Errorf("PID %d cannot be inspected with the current launcher permissions: %w", pid, err)
			}
			return false, exitFailure, err
		}
		waitResult, _, _ := procWaitForSingleObject.Call(uintptr(handle), 2000)
		syscall.CloseHandle(handle)
		if waitResult == waitObject0 {
			return false, 0, nil
		}
		return false, exitIdentityMismatch, fmt.Errorf("PID %d %s executable path is unavailable", pid, label)
	}
	if !samePath(actual, expectedPath) {
		if processNameDiffers(filepath.Base(actual), expectedPath) {
			return false, 0, nil
		}
		return false, exitIdentityMismatch, fmt.Errorf("PID %d is %s, expected %s", pid, actual, expectedPath)
	}
	return true, 0, nil
}

func terminateExactProcess(pid int, expectedPath string, label string) (bool, int, error) {
	active, code, inspectErr := inspectExactProcess(pid, expectedPath, label)
	if inspectErr != nil {
		return false, code, inspectErr
	}
	if !active {
		return false, 0, nil
	}
	handle, err := openProcess(uint32(pid), processTerminate|synchronize|processQueryLimitedInformation)
	if err != nil {
		if errors.Is(err, syscall.ERROR_ACCESS_DENIED) {
			return false, exitAccessDenied, fmt.Errorf("PID %d %s cannot be terminated with the current launcher permissions: %w", pid, label, err)
		}
		return false, exitFailure, err
	}
	defer syscall.CloseHandle(handle)
	if err := verifySameProcessSecurity(handle); err != nil {
		// 进程可能刚好在这几毫秒内退出（句柄仍可打开但令牌不再可读）；
		// 已退出按成功处理，还活着才报权限不足。
		if processHandleSignaled(handle) {
			return false, 0, nil
		}
		return false, exitAccessDenied, err
	}
	result, _, callErr := procTerminateProcess.Call(uintptr(handle), 0)
	if result == 0 {
		if errors.Is(callErr, syscall.ERROR_ACCESS_DENIED) {
			// WorkBuddy 是 Electron 多进程应用：主进程退出后，gpu/renderer/utility
			// 子进程会在同一瞬间自行退出。对已经终止的进程调用 TerminateProcess
			// 会返回 ERROR_ACCESS_DENIED（实测），不能把它误判成权限不足（错误码 11）。
			if processHandleSignaled(handle) {
				return false, 0, nil
			}
			return false, exitAccessDenied, fmt.Errorf("PID %d %s cannot be terminated with the current launcher permissions: %w", pid, label, callErr)
		}
		return false, exitFailure, callErr
	}
	waitResult, _, callErr := procWaitForSingleObject.Call(uintptr(handle), 15000)
	if waitResult != waitObject0 {
		return false, exitFailure, fmt.Errorf("PID %d did not exit: %v", pid, callErr)
	}
	return true, 0, nil
}

// processHandleSignaled 判断带 SYNCHRONIZE 权限的进程句柄是否已经发出退出信号。
// 用于区分「进程已经退出」（正常，不算失败）与「还活着但杀不掉」（真正权限不足）；
// 等到 2 秒是因为正在退出的子进程可能要一点时间走完内核清理。
func processHandleSignaled(handle syscall.Handle) bool {
	waitResult, _, _ := procWaitForSingleObject.Call(uintptr(handle), 2000)
	return waitResult == waitObject0
}

func terminateExactNode(pid int, expectedNode string) (bool, int, error) {
	return terminateExactProcess(pid, expectedNode, "node")
}

// callerAncestors returns the caller PID plus every ancestor PID visible in the
// same snapshot. --stop-lifecycle is spawned by the running launcher, so without
// this exclusion the helper would terminate the very process that asked for it:
// keepWork.exe 被杀掉以后，它的子进程（win-launcher.js）下一次往 stdout（父进程
// 用管道转发到 native-launcher.log）写日志就会抛 EPIPE，Node 对未监听的 stream
// error 直接退出——启动走到一半静默消失，用户只看到进度条停住，第二次点才好。
func callerAncestors(records []processRecord, pid int) map[uint32]bool {
	chain := map[uint32]bool{}
	if pid <= 0 {
		return chain
	}
	byPID := make(map[uint32]processRecord, len(records))
	for _, record := range records {
		byPID[record.PID] = record
	}
	current := uint32(pid)
	// 64 步足够覆盖真实进程树；遇到环路或断链立即停，避免异常数据把循环卡住。
	for steps := 0; steps < 64; steps++ {
		if current == 0 || chain[current] {
			break
		}
		chain[current] = true
		record, ok := byPID[current]
		if !ok {
			break
		}
		current = record.ParentPID
	}
	return chain
}

func stopInstalledLauncher(profile, appDir string, elevated bool, callerPID int) int {
	expectedLauncher := filepath.Join(appDir, "keepWork.exe")
	records, err := enumerateProcesses()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return exitFailure
	}
	// 安装程序调用时不带 --caller-pid，行为与之前完全一致；只有启动器自己
	// 请求停止 lifecycle 时才需要保护它以及它的祖先链。
	spared := callerAncestors(records, callerPID)
	matches := make([]processRecord, 0, 1)
	for _, record := range records {
		// The --stop-lifecycle helper is itself keepWork.exe from the
		// target directory. Exclude this helper and the verified caller chain;
		// every other match remains subject to the single-process fail-closed
		// boundary below.
		if record.PID == uint32(os.Getpid()) || spared[record.PID] {
			continue
		}
		if strings.EqualFold(record.Name, "keepWork.exe") && samePath(record.Path, expectedLauncher) {
			matches = append(matches, record)
		}
	}
	if len(matches) > 1 {
		fmt.Fprintln(os.Stderr, "发现多个当前安装目录的 keepWork 进程，已拒绝批量结束")
		return exitIdentityMismatch
	}
	if len(matches) == 0 {
		return 0
	}
	if elevated && !elevatedSessionAllowed(profile, appDir) {
		fmt.Fprintln(os.Stderr, "installed keepWork launcher is still running; lifecycle stop requires standard user privilege")
		return exitAccessDenied
	}
	_, code, stopErr := terminateExactProcess(int(matches[0].PID), expectedLauncher, "launcher")
	if stopErr != nil {
		fmt.Fprintln(os.Stderr, stopErr)
		return code
	}
	return 0
}

// previousBrandProcesses 找出旧版 WorkDaddy 的进程：
// 可执行文件落在名为 WorkDaddy 的目录下，或本身就是 WorkDaddyLauncher.exe。
// 自己这一套（当前安装目录）一律排除，避免把刚起来的 keepWork 当成旧版。
func previousBrandProcesses(appDir string) ([]processRecord, error) {
	records, err := enumerateProcesses()
	if err != nil {
		return nil, err
	}
	self := uint32(os.Getpid())
	own := strings.ToLower(strings.ReplaceAll(filepath.Clean(appDir), "/", `\`))
	matches := make([]processRecord, 0, 4)
	for _, record := range records {
		if record.PID == self || record.PID == 0 || strings.TrimSpace(record.Path) == "" {
			continue
		}
		path := strings.ToLower(strings.ReplaceAll(record.Path, "/", `\`))
		if own != "" && strings.HasPrefix(path, own+`\`) {
			continue
		}
		if strings.EqualFold(record.Name, "WorkDaddyLauncher.exe") ||
			strings.Contains(filepath.Dir(path), `\workdaddy`) {
			matches = append(matches, record)
		}
	}
	return matches, nil
}

// promptStopPreviousBrand 在启动前拦一道：旧版还开着就占着 CDP/UI 端口，
// 而且会让旧数据导入整轮跳过。让用户选择是否关掉它，关了再继续。
// 返回 false 表示用户选择退出。
func promptStopPreviousBrand(appDir, profile string) bool {
	matches, err := previousBrandProcesses(appDir)
	if err != nil {
		// 枚举失败不阻断启动，交给后续流程自己报错
		fmt.Fprintln(os.Stderr, "cannot enumerate processes:", err)
		return true
	}
	if len(matches) == 0 {
		return true
	}

	names := make([]string, 0, len(matches))
	for _, match := range matches {
		names = append(names, fmt.Sprintf("%s (PID %d)", match.Name, match.PID))
	}
	message := fmt.Sprintf(
		"检测到旧版 WorkDaddy 仍在运行：\n%s\n\n它会占用调试端口与界面端口，也会让旧数据导入整轮跳过。\n\n现在关闭它并继续启动吗？",
		strings.Join(names, "\n"),
	)
	if messageBox(productName(profile), message, mbYesNo|mbIconQuestion) != idYes {
		return false
	}

	failed := make([]string, 0, len(matches))
	for _, match := range matches {
		if _, _, terminateErr := terminateExactProcess(int(match.PID), match.Path, match.Name); terminateErr != nil {
			failed = append(failed, fmt.Sprintf("%s (PID %d)", match.Name, match.PID))
		}
	}
	if len(failed) > 0 {
		messageBox(productName(profile),
			"无法结束以下旧版进程：\n"+strings.Join(failed, "\n")+"\n\n请手动退出 WorkDaddy 后重试。",
			mbOK|mbIconError)
		return false
	}
	return true
}

func uniqueWorkBuddyInstallRoot(profile string, target workBuddyTarget, matches []processRecord) (string, error) {
	roots := make([]string, 0, len(matches))
	for _, match := range matches {
		if strings.TrimSpace(match.Path) == "" {
			return "", fmt.Errorf("PID %d WorkBuddy executable path is unavailable", match.PID)
		}
		root := workBuddyInstallRoot(target.Binary, match.Path)
		if root == "" {
			return "", fmt.Errorf("PID %d WorkBuddy is outside the verified install root", match.PID)
		}
		found := false
		for _, existing := range roots {
			if samePath(existing, root) {
				found = true
				break
			}
		}
		if !found {
			roots = append(roots, root)
		}
	}
	if len(roots) != 1 {
		return "", fmt.Errorf("发现多个 %s 安装目录中的 WorkBuddy 进程，已拒绝批量结束", productName(profile))
	}
	if target.Binary != "" && !samePath(roots[0], filepath.Dir(target.Binary)) {
		return "", fmt.Errorf("WorkBuddy 进程不属于目标安装目录，已拒绝结束")
	}
	return roots[0], nil
}

func terminateWorkBuddyTarget(profile string, target workBuddyTarget) int {
	elevated, err := isElevated()
	if err != nil {
		fmt.Fprintln(os.Stderr, "cannot determine helper privilege:", err)
		return exitFailure
	}
	if elevated && !elevatedSessionAllowed(profile, helperAppDir()) {
		fmt.Fprintln(os.Stderr, "WorkBuddy termination requires standard user privilege")
		return exitAccessDenied
	}
	matches, err := matchingWorkBuddyProcessesForTarget(profile, target)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return exitFailure
	}
	if len(matches) == 0 {
		return 0
	}
	if _, err := uniqueWorkBuddyInstallRoot(profile, target, matches); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return exitIdentityMismatch
	}
	// 每个 PID 都按 CIM 快照里的真实路径再验证并结束：stub 在安装根，
	// 版本化主程序在 versions/<ver>/，二者路径不同，不能共用一个 expectedPath。
	for _, match := range rootFirstWorkBuddyMatches(matches) {
		if _, code, stopErr := terminateExactProcess(int(match.PID), match.Path, "WorkBuddy"); stopErr != nil {
			fmt.Fprintln(os.Stderr, stopErr)
			return code
		}
	}
	return 0
}

// rootFirstWorkBuddyMatches 把父进程不在匹配集合里的根进程（stub、Electron 主进程）
// 排到前面先结束：主进程退出后 gpu/renderer/utility 子进程会跟着回收，避免先杀子进程
// 被 Electron 立即拉起，也减少逐个子进程强杀时的退出竞态。
func rootFirstWorkBuddyMatches(matches []processRecord) []processRecord {
	ids := make(map[uint32]bool, len(matches))
	for _, match := range matches {
		ids[match.PID] = true
	}
	roots := make([]processRecord, 0, len(matches))
	children := make([]processRecord, 0, len(matches))
	for _, match := range matches {
		if ids[match.ParentPID] {
			children = append(children, match)
			continue
		}
		roots = append(roots, match)
	}
	return append(roots, children...)
}

func terminateWorkBuddy(profile string) int {
	return terminateWorkBuddyTarget(profile, configuredTarget(profile))
}

// recoverWatchdogPID uses the process tree only as a recovery proof when the
// user-writable watchdog.pid disappeared during an install/update race. The
// daemon PID comes from the profile lock file and both processes must use the
// exact bundled Node executable. Any ambiguity remains fail-closed.
func recoverWatchdogPID(records []processRecord, expectedNode string, daemonPID int) (int, error) {
	if daemonPID <= 0 {
		return 0, nil
	}
	var daemon *processRecord
	for index := range records {
		record := &records[index]
		if record.PID == uint32(daemonPID) && samePath(record.Path, expectedNode) {
			if daemon != nil {
				return 0, fmt.Errorf("daemon PID %d appears more than once", daemonPID)
			}
			daemon = record
		}
	}
	if daemon == nil || daemon.ParentPID == 0 {
		return 0, nil
	}
	candidates := make([]processRecord, 0, 1)
	for _, record := range records {
		if record.PID == daemon.ParentPID && samePath(record.Path, expectedNode) {
			candidates = append(candidates, record)
		}
	}
	if len(candidates) != 1 {
		if len(candidates) > 1 {
			return 0, fmt.Errorf("daemon PID %d has multiple bundled Node parents", daemonPID)
		}
		return 0, nil
	}
	candidate := candidates[0]
	if strings.TrimSpace(candidate.Path) == "" {
		return 0, nil
	}
	return int(candidate.PID), nil
}

func stopLifecycle(profile, appDir string, elevated bool, callerPID int) int {
	dir, err := dataDir(profile)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return exitFailure
	}
	expectedNode := filepath.Join(appDir, "scripts", "runtime", "node", "node.exe")
	watchdogPath := filepath.Join(dir, "watchdog.pid")
	watchdogPID := readPID(watchdogPath)
	watchdogPresent := false
	if _, statErr := os.Stat(watchdogPath); statErr == nil {
		watchdogPresent = true
	} else if !os.IsNotExist(statErr) {
		fmt.Fprintln(os.Stderr, statErr)
		return exitFailure
	}
	if watchdogPresent && watchdogPID <= 0 {
		fmt.Fprintln(os.Stderr, "watchdog.pid 内容无效")
		return exitIdentityMismatch
	}
	daemonPID := readLockPID(filepath.Join(dir, ".daemon.lock"))
	expectedNode = adoptVerifiedLifecycleNode(profile, appDir, daemonPID, watchdogPID)
	if !watchdogPresent && daemonPID > 0 {
		records, enumerateErr := enumerateProcesses()
		if enumerateErr != nil {
			fmt.Fprintln(os.Stderr, enumerateErr)
			return exitFailure
		}
		recovered, recoverErr := recoverWatchdogPID(records, expectedNode, daemonPID)
		if recoverErr != nil {
			fmt.Fprintln(os.Stderr, recoverErr)
			return exitIdentityMismatch
		}
		if recovered > 0 {
			watchdogPID = recovered
			watchdogPresent = true
		} else {
			for _, record := range records {
				if record.PID == uint32(daemonPID) && samePath(record.Path, expectedNode) {
					fmt.Fprintln(os.Stderr, "watchdog.pid 缺失且无法证明当前 daemon 的唯一 watchdog，已拒绝只停止 daemon")
					return exitIdentityMismatch
				}
			}
		}
	}
	pidFiles := []struct {
		path string
		pid  int
	}{
		{watchdogPath, watchdogPID},
		{filepath.Join(dir, ".daemon.lock"), daemonPID},
	}
	seen := map[int]bool{}
	for _, candidate := range pidFiles {
		if candidate.pid <= 0 || seen[candidate.pid] {
			continue
		}
		seen[candidate.pid] = true
		// An elevated helper may clear a stale PID. Active lifecycle work
		// additionally requires saved consent and same-token-security checks.
		active, code, inspectErr := inspectExactProcess(candidate.pid, expectedNode, "node")
		if inspectErr != nil {
			fmt.Fprintln(os.Stderr, inspectErr)
			return code
		}
		if !active {
			continue
		}
		if elevated && !elevatedSessionAllowed(profile, appDir) {
			fmt.Fprintln(os.Stderr, "running keepWork lifecycle requires standard user privilege")
			return exitAccessDenied
		}
		_, code, stopErr := terminateExactNode(candidate.pid, expectedNode)
		if stopErr != nil {
			fmt.Fprintln(os.Stderr, stopErr)
			return code
		}
	}
	for _, candidate := range pidFiles {
		if candidate.path != "" {
			_ = os.Remove(candidate.path)
		}
	}
	if code := stopInstalledLauncher(profile, appDir, elevated, callerPID); code != 0 {
		return code
	}
	return 0
}

// callerPIDArgument parses --caller-pid. 0 means "no caller hint": the process
// boundary then behaves exactly like the installer path (every other launcher in
// the install directory remains subject to termination).
func callerPIDArgument() int {
	raw := strings.TrimSpace(argumentValue("--caller-pid"))
	if raw == "" {
		return 0
	}
	pid, err := strconv.Atoi(raw)
	if err != nil || pid <= 0 {
		return 0
	}
	return pid
}

// profileUiPorts returns the fixed UI-port candidates for a profile in
// preference order. They mirror scripts/ui-port.js PROFILE_UI_PORTS.
func profileUiPorts(profile string) []int {
	if profile == profileCodeCN {
		return []int{47834, 17834, 27834, 37834}
	}
	if profile == profileCodeIntl {
		return []int{47835, 17835, 27835, 37835}
	}
	if profile == profileAI {
		return []int{47833, 17833, 27833, 37833}
	}
	return []int{47832, 17832, 27832, 37832}
}

// persistedUiPort reads DATA_DIR/ui-port.json and returns the recorded port
// when it belongs to this profile's candidate list, otherwise 0.
func persistedUiPort(profile, dir string) int {
	data, err := os.ReadFile(filepath.Join(dir, "ui-port.json"))
	if err != nil {
		return 0
	}
	var state struct {
		ProfileID string `json:"profileId"`
		Port      int    `json:"port"`
	}
	if json.Unmarshal(data, &state) != nil || state.ProfileID != profile || state.Port <= 0 {
		return 0
	}
	for _, port := range profileUiPorts(profile) {
		if port == state.Port {
			return port
		}
	}
	return 0
}

// listenerPidOnPort resolves the unique PID listening on a TCP port through
// netstat. It is visible for elevated listeners from a standard process.
func listenerPidOnPort(port int) (int, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "netstat", "-ano").Output()
	if err != nil {
		return 0, fmt.Errorf("netstat failed: %w", err)
	}
	target := fmt.Sprintf(":%d", port)
	pids := map[int]bool{}
	for _, line := range strings.Split(string(out), "\n") {
		if !strings.Contains(line, target) || !strings.Contains(line, "LISTENING") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		pid, parseErr := strconv.Atoi(fields[len(fields)-1])
		if parseErr != nil {
			continue
		}
		pids[pid] = true
	}
	if len(pids) != 1 {
		if len(pids) == 0 {
			return 0, fmt.Errorf("no listener found on port %d", port)
		}
		return 0, fmt.Errorf("multiple listeners found on port %d", port)
	}
	for pid := range pids {
		return pid, nil
	}
	return 0, fmt.Errorf("no listener found on port %d", port)
}

func fetchDaemonStatus(port int, token string) (*daemonStatus, error) {
	client := &http.Client{
		Timeout: 3 * time.Second,
		Transport: &http.Transport{
			Proxy: nil,
		},
	}
	request, err := http.NewRequest("GET", fmt.Sprintf("http://127.0.0.1:%d/api/status", port), nil)
	if err != nil {
		return nil, err
	}
	request.Header.Set("X-keepWork-Token", token)
	response, err := client.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("status endpoint returned %s", response.Status)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	var status daemonStatus
	if json.Unmarshal(body, &status) != nil {
		return nil, errors.New("status endpoint returned invalid JSON")
	}
	return &status, nil
}

// authenticatedDaemonStatus proves that a listener belongs to this profile's
// daemon. It is used during upgrades when the current lifecycle was started
// from a portable directory different from the installer target directory.
func authenticatedDaemonStatus(profile string) (*daemonStatus, error) {
	dir, err := dataDir(profile)
	if err != nil {
		return nil, err
	}
	tokenData, err := os.ReadFile(filepath.Join(dir, ".api-token"))
	if err != nil {
		return nil, errors.New("当前 profile 缺少本地 API 身份凭证")
	}
	token := strings.TrimSpace(string(tokenData))
	if len(token) != 64 {
		return nil, errors.New("当前 profile 的本地 API 身份凭证无效")
	}
	ports := profileUiPorts(profile)
	if persisted := persistedUiPort(profile, dir); persisted > 0 {
		ports = append([]int{persisted}, ports...)
	}
	expectedDataDir := strings.TrimRight(filepath.Clean(dir), `\/`)
	for _, port := range ports {
		status, fetchErr := fetchDaemonStatus(port, token)
		if fetchErr != nil || !status.OK || status.PID <= 0 ||
			status.Profile.ID != profile || strings.TrimSpace(status.DataDir) == "" ||
			strings.TrimSpace(status.AppDir) == "" {
			continue
		}
		actualDataDir := strings.TrimRight(filepath.Clean(status.DataDir), `\/`)
		if !strings.EqualFold(actualDataDir, expectedDataDir) {
			continue
		}
		listenerPID, listenErr := listenerPidOnPort(port)
		if listenErr != nil || listenerPID != status.PID {
			continue
		}
		return status, nil
	}
	return nil, errors.New("无法通过本地身份凭证确认正在运行的本 profile 生命周期")
}

// adoptVerifiedLifecycleNode allows an installer to stop a same-profile
// portable lifecycle when its app directory differs from the new install
// target. The authenticated daemon status binds the alternate node path to
// the current profile and data directory; without that proof, the original
// target path remains mandatory and the helper fails closed.
func adoptVerifiedLifecycleNode(profile, appDir string, daemonPID, watchdogPID int) string {
	expectedNode := filepath.Join(appDir, "scripts", "runtime", "node", "node.exe")
	if daemonPID <= 0 || watchdogPID <= 0 {
		return expectedNode
	}
	actualDaemon := queryProcessPath(uint32(daemonPID))
	actualWatchdog := queryProcessPath(uint32(watchdogPID))
	if actualDaemon == "" || !samePath(actualDaemon, actualWatchdog) || samePath(actualDaemon, expectedNode) {
		return expectedNode
	}
	status, err := authenticatedDaemonStatus(profile)
	if err != nil || status.PID != daemonPID {
		return expectedNode
	}
	statusNode := filepath.Join(status.AppDir, "scripts", "runtime", "node", "node.exe")
	if !samePath(statusNode, actualDaemon) {
		return expectedNode
	}
	return actualDaemon
}

// authenticatedElevatedDaemonStatus proves that the running daemon for this
// profile is the exact current-profile lifecycle using the local API token:
// the per-profile /api/status response must report ok, a positive PID, the
// matching profile id, elevated privilege and the matching data directory,
// and the port listener must be the reported PID itself. This is a
// non-termination capability proof: it never touches the remote process.
func authenticatedElevatedDaemonStatus(profile string) (*daemonStatus, error) {
	dir, err := dataDir(profile)
	if err != nil {
		return nil, err
	}
	tokenData, err := os.ReadFile(filepath.Join(dir, ".api-token"))
	if err != nil {
		return nil, errors.New("当前 profile 缺少本地 API 身份凭证")
	}
	token := strings.TrimSpace(string(tokenData))
	if len(token) != 64 {
		return nil, errors.New("当前 profile 的本地 API 身份凭证无效")
	}
	ports := profileUiPorts(profile)
	if persisted := persistedUiPort(profile, dir); persisted > 0 {
		ports = append([]int{persisted}, ports...)
	}
	expectedDataDir := strings.TrimRight(filepath.Clean(dir), `\/`)
	for _, port := range ports {
		status, fetchErr := fetchDaemonStatus(port, token)
		if fetchErr != nil {
			continue
		}
		if !status.OK || status.PID <= 0 || status.Profile.ID != profile ||
			status.Privilege != "elevated" || strings.TrimSpace(status.DataDir) == "" {
			continue
		}
		actualDataDir := strings.TrimRight(filepath.Clean(status.DataDir), `\/`)
		if !strings.EqualFold(actualDataDir, expectedDataDir) {
			continue
		}
		listenerPid, listenErr := listenerPidOnPort(port)
		if listenErr != nil || listenerPid != status.PID {
			continue
		}
		return status, nil
	}
	return nil, errors.New("无法通过本地身份凭证确认正在运行的本 profile 生命周期")
}

func appendLog(dir string, args ...any) *os.File {
	_ = os.MkdirAll(dir, 0700)
	file, err := os.OpenFile(filepath.Join(dir, "native-launcher.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return nil
	}
	fmt.Fprintln(file, append([]any{time.Now().Format(time.RFC3339)}, args...)...)
	return file
}

func startupFailureMessage(code int) string {
	var detail string
	switch code {
	case 3:
		detail = "等待 WorkBuddy 调试端口超时。请确认官方更新已完成，并完全退出旧实例后从 keepWork 重试。若 WorkBuddy 5.14+ 已禁用调试端口，可直接打开独立控制台 http://127.0.0.1:47832/ 或以 --standalone 启动。"
	case exitAccessDenied:
		detail = "无法以当前权限检查或关闭旧 WorkBuddy 实例。请手动退出旧实例，检查 WorkBuddy 的兼容性设置，取消“以管理员身份运行”后重试。"
	case exitIdentityMismatch:
		detail = "无法验证旧进程的路径、账号或会话身份，已停止操作。请手动退出旧实例后重试；若仍失败，请重新选择客户端安装路径。"
	case exitPreserveLifecycle:
		detail = "无法安全确认当前组件的归属，已保留现有进程。请手动退出当前客户端及其 keepWork 后重试。"
	case 14:
		detail = "WorkBuddy 启动进程异常退出。请等待官方更新完成后重试；具体退出码（含十六进制）见日志。"
	case 15:
		detail = "WorkBuddy 安装文件仍在变化或尚不完整。请等待官方更新完成后重试。"
	default:
		detail = "启动失败。请查看日志中的具体原因。"
	}
	return fmt.Sprintf("%s\n\n错误码：%d\n详细信息已写入 native-launcher.log。", detail, code)
}

func runNodeLauncher(appDir, profile string) int {
	dir, err := dataDir(profile)
	if err != nil {
		messageBox(productName(profile), "无法确定 keepWork 数据目录："+err.Error(), mbOK|mbIconError)
		return exitFailure
	}
	logFile := appendLog(dir, "launch", "profile="+profile, "appDir="+appDir)
	if logFile != nil {
		defer logFile.Close()
	}
	node := filepath.Join(appDir, "scripts", "runtime", "node", "node.exe")
	launcher := filepath.Join(appDir, "scripts", "win-launcher.js")
	if _, err := os.Stat(node); err != nil {
		messageBox(productName(profile), "安装文件不完整：找不到内置 Node.js。请重新安装。", mbOK|mbIconError)
		return exitFailure
	}
	if _, err := os.Stat(launcher); err != nil {
		messageBox(productName(profile), "安装文件不完整：找不到启动脚本。请重新安装。", mbOK|mbIconError)
		return exitFailure
	}

	for {
		args := []string{launcher}
		if hasArgument("--standalone") {
			args = append(args, "--standalone")
		}
		if hasArgument("--browser") {
			args = append(args, "--browser")
		}
		cmd := exec.Command(node, args...)
		cmd.Dir = filepath.Join(appDir, "scripts")
		cmd.Env = append(os.Environ(), "WBSWITCH_NATIVE_LAUNCHER=1", "WBSWITCH_PROFILE="+profile, "WBSWITCH_APP_DIR="+appDir)
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		if logFile != nil {
			cmd.Stdout = io.MultiWriter(logFile)
			cmd.Stderr = io.MultiWriter(logFile)
		}
		err := cmd.Run()
		code := 0
		if err != nil {
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) {
				code = exitErr.ExitCode()
			} else {
				code = exitFailure
			}
		}
		if code == exitWorkBuddyRunning {
			choice := messageBox(productName(profile), "WorkBuddy 已经打开，但没有启用 keepWork 所需的调试端口。\n\n请完全退出 WorkBuddy，然后点击“重试”。", mbRetryCancel|mbIconWarning)
			if choice == idRetry {
				continue
			}
			return 0
		}
		if code != 0 {
			messageBox(productName(profile), startupFailureMessage(code), mbOK|mbIconError)
		}
		return code
	}
}

func helperMain(appDir, profile string) (bool, int) {
	if hasArgument("--tray-quit") {
		// daemon 在独立控制台窗口关闭时调用：通知托盘走彻底退出流程。
		return true, requestTrayQuit(appDir, profile)
	}
	if hasArgument("--tray") {
		// 常驻系统托盘子进程：由 daemon 在后台服务就绪后拉起并巡检，
		// 不进入正常启动链，也不占用启动锁/提权分支（tray.go）。
		return true, runTray(appDir, profile)
	}
	if hasArgument("--desktop-token-status") {
		token, err := openDesktopToken(tokenQuery)
		if err != nil {
			return true, exitFailure
		}
		defer syscall.CloseHandle(token)
		elevated, err := tokenIsElevated(token)
		if err != nil {
			return true, exitFailure
		}
		if !elevated {
			return true, 0
		}
		if desktopSessionSupportsElevated() {
			return true, exitElevated
		}
		return true, exitAccessDenied
	}
	if hasArgument("--accept-elevated-session") {
		if err := saveElevatedConsent(profile, helperAppDir()); err != nil {
			fmt.Fprintln(os.Stderr, err)
			return true, exitAccessDenied
		}
		return true, 0
	}
	if hasArgument("--check-elevated-session") {
		if elevatedSessionAllowed(profile, helperAppDir()) {
			return true, 0
		}
		return true, exitAccessDenied
	}
	if hasArgument("--confirm-dir-switch") {
		fromDir := strings.TrimSpace(argumentValue("--from-dir"))
		toDir := strings.TrimSpace(argumentValue("--to-dir"))
		if !filepath.IsAbs(fromDir) || !filepath.IsAbs(toDir) || samePath(fromDir, toDir) ||
			strings.ContainsAny(fromDir, "\r\n") || strings.ContainsAny(toDir, "\r\n") {
			return true, exitUsage
		}
		name := productName(profile)
		message := fmt.Sprintf(
			"检测到 %s 的后台服务正在由另一个目录的 keepWork 运行：\n\n%s\n\n"+
				"是否停止旧后台服务并切换到：\n\n%s\n\n"+
				"停止旧服务会中断它正在进行的会话同步与自动化任务；如果旧目录的客户端仍在使用，请先保存工作。\n\n"+
				"选择“是”停止旧服务并继续启动；选择“否”取消本次启动。",
			name, filepath.Clean(fromDir), filepath.Clean(toDir))
		if messageBox(name, message, mbYesNo|mbIconQuestion|mbDefButton2) != idYes {
			return true, exitUserCancelled
		}
		return true, 0
	}
	if hasArgument("--elevation-state") {
		// 只读探测：给 JS 启动器判断是否处于「管理员模式」，以及当前提权是否已获许可。
		elevated, err := isElevated()
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			return true, exitFailure
		}
		dir := helperAppDir()
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
			"profile":                 profile,
			"appDir":                  dir,
			"elevated":                elevated,
			"hostRequiresAdmin":       hostRequiresElevation(dir),
			"selfRequiresAdmin":       selfRequiresElevation(dir),
			"elevatedAllowed":         elevated && elevatedSessionAllowed(profile, dir),
			"desktopSupportsElevated": desktopSessionSupportsElevated(),
		})
		return true, 0
	}
	if hasArgument("--workbuddy-privilege") {
		// 只读：宿主是否被设置为以管理员身份运行（RUNASADMIN）。
		dir := helperAppDir()
		needs := hostRequiresElevation(dir)
		if binary := argumentValue("--binary"); binary != "" {
			needs = layersRequireAdmin(compatLayersFor(binary))
		}
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"hostRequiresAdmin": needs, "appDir": dir})
		return true, 0
	}
	if hasArgument("--workbuddy-elevated") {
		// 只读：当前运行中的 WorkBuddy 进程是否全部为提权进程。
		// 管理员模式下若宿主仍是普通权限（此前按普通模式启动过），需要精确重启迁移。
		//
		// 三态语义：elevated / standard / unknown。
		//   - allElevated=true   → 所有匹配进程都明确是提权；
		//   - allStandard=true   → 所有匹配进程都明确是普通权限（这才是要升级的旧宿主）；
		//   - 有任何 unknown      → allElevated=false 且 allStandard=false，调用方必须
		//                          fail-closed（不因探测不到就重启宿主）。
		target := configuredTarget(profile)
		if binary := argumentValue("--binary"); binary != "" {
			target = targetForBinary(profile, binary)
		}
		matches, err := matchingWorkBuddyProcessesForTarget(profile, target)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			return true, exitFailure
		}
		elevatedPIDs := make([]uint32, 0, len(matches))
		standardPIDs := make([]uint32, 0)
		unknownPIDs := make([]uint32, 0)
		for _, match := range matches {
			switch processElevation(match.PID) {
			case "elevated":
				elevatedPIDs = append(elevatedPIDs, match.PID)
			case "standard":
				standardPIDs = append(standardPIDs, match.PID)
			default:
				unknownPIDs = append(unknownPIDs, match.PID)
			}
		}
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
			"running":      len(matches) > 0,
			"count":        len(matches),
			"allElevated":  len(matches) > 0 && len(elevatedPIDs) == len(matches),
			"allStandard":  len(matches) > 0 && len(standardPIDs) == len(matches),
			"elevatedPids": elevatedPIDs,
			"standardPids": standardPIDs,
			"unknownPids":  unknownPIDs,
		})
		return true, 0
	}
	if hasArgument("--launch-context") {
		elevated, err := isElevated()
		if err != nil {
			return true, exitFailure
		}
		if elevated && !elevatedSessionAllowed(profile, helperAppDir()) {
			return true, exitElevated
		}
		privilege := "standard"
		if elevated {
			privilege = "elevated"
		}
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"profile": profile, "privilege": privilege})
		return true, 0
	}

	if hasArgument("--target-info") {
		target := configuredTarget(profile)
		output := argumentValue("--output")
		if target.Binary == "" || output == "" || !filepath.IsAbs(output) || strings.ContainsAny(target.Binary, "\r\n") {
			return true, exitFailure
		}
		version := strings.TrimSpace(target.Version)
		if version == "" {
			version = fileVersion(target.Binary)
		}
		clientType := strings.TrimSpace(target.ClientType)
		if strings.ContainsAny(version, "\r\n") || strings.ContainsAny(clientType, "\r\n") {
			return true, exitFailure
		}
		if os.WriteFile(output, []byte(target.Binary+"\r\n"+version+"\r\n"+clientType+"\r\n"), 0600) != nil {
			return true, exitFailure
		}
		return true, 0
	}
	if hasArgument("--file-version") {
		binary := argumentValue("--binary")
		if binary == "" || !filepath.IsAbs(binary) {
			return true, exitUsage
		}
		version := fileVersion(binary)
		if version == "" {
			return true, exitFailure
		}
		fmt.Fprintln(os.Stdout, version)
		return true, 0
	}
	if hasArgument("--check-workbuddy") {
		target := configuredTarget(profile)
		if binary := argumentValue("--binary"); binary != "" {
			target = targetForBinary(profile, binary)
			if target.Binary == "" {
				return true, exitUsage
			}
		}
		matches, err := matchingWorkBuddyProcessesForTarget(profile, target)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			return true, exitFailure
		}
		if len(matches) > 0 {
			return true, exitWorkBuddyRunning
		}
		return true, 0
	}
	if hasArgument("--list-previous-brand") {
		matches, err := previousBrandProcesses(helperAppDir())
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			return true, exitFailure
		}
		if matches == nil {
			matches = []processRecord{}
		}
		_ = json.NewEncoder(os.Stdout).Encode(matches)
		return true, 0
	}
	if hasArgument("--list-workbuddy") {
		matches, err := matchingWorkBuddyProcesses(profile)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			return true, exitFailure
		}
		_ = json.NewEncoder(os.Stdout).Encode(matches)
		return true, 0
	}
	if hasArgument("--terminate-workbuddy") {
		if binary := argumentValue("--binary"); binary != "" {
			target := targetForBinary(profile, binary)
			if target.Binary == "" {
				return true, exitUsage
			}
			return true, terminateWorkBuddyTarget(profile, target)
		}
		return true, terminateWorkBuddy(profile)
	}
	if hasArgument("--stop-lifecycle") {
		elevated, err := isElevated()
		if err != nil {
			fmt.Fprintln(os.Stderr, "cannot determine helper privilege:", err)
			return true, exitFailure
		}
		targetApp := argumentValue("--app-dir")
		if targetApp == "" {
			targetApp = appDir
		}
		code := stopLifecycle(profile, targetApp, elevated, callerPIDArgument())
		if code == exitAccessDenied && !elevated {
			// A standard helper cannot terminate an elevated lifecycle. Before
			// failing closed, prove with the per-profile API token that the
			// running daemon is this exact profile's lifecycle; the installer
			// then preserves it and continues instead of blocking upgrades.
			if status, verifyErr := authenticatedElevatedDaemonStatus(profile); verifyErr == nil {
				fmt.Fprintln(os.Stderr, "verified elevated lifecycle preserved pid="+strconv.Itoa(status.PID))
				return true, exitPreserveLifecycle
			} else {
				fmt.Fprintln(os.Stderr, "elevated lifecycle verification failed:", verifyErr)
			}
		}
		return true, code
	}
	if hasArgument("--self-test") {
		elevated, err := isElevated()
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			return true, exitFailure
		}
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"profile": profile, "appDir": appDir, "elevated": elevated})
		return true, 0
	}
	return false, 0
}

func main() {
	appDir, err := executableDir()
	if err != nil {
		os.Exit(exitFailure)
	}
	profile := readProfile(appDir)
	if handled, code := helperMain(appDir, profile); handled {
		os.Exit(code)
	}

	// 启动器必须与 scripts/ 同级（它按自身所在目录推导安装目录）。
	// 被放到 output/ 之类子目录时，先给一句能照着做的提示，
	// 否则会掉进提权分支，报成「无法自动切换到普通用户权限」这种误导性错误。
	if _, statErr := os.Stat(filepath.Join(appDir, "scripts", "win-launcher.js")); statErr != nil {
		messageBox(productName(profile), "启动器不在安装目录。\n\nkeepWork.exe 必须与 scripts\\ 目录同级。请运行安装目录里的启动器，而不是构建产物副本。", mbOK|mbIconError)
		os.Exit(exitFailure)
	}

	elevated, err := isElevated()
	if err != nil {
		messageBox(productName(profile), "无法确认当前 Windows 权限，已停止启动。", mbOK|mbIconError)
		os.Exit(exitFailure)
	}
	// ---- 管理员模式（elevated mode）判定 ----
	// 明确要求管理员模式的信号：宿主被设为 RUNASADMIN / keepWork 自身 RUNASADMIN /
	// --elevated-mode / 安装目录 keepWork.elevated 标记。没有这些信号时维持原有
	// 行为（提权入口自动降回普通令牌；UAC 关闭的桌面走既有兼容许可流程）。
	hostNeedsElevation := hostRequiresElevation(appDir)
	selfNeedsElevation := selfRequiresElevation(appDir)
	wantElevatedMode := hostNeedsElevation || selfNeedsElevation
	if elevated {
		allowed := false
		consentNote := ""
		messageShown := false
		if wantElevatedMode {
			// 管理员模式：用户显式要求「全部管理员」。不再降权；首次需确认一次。
			allowed = elevatedSessionAllowed(profile, appDir)
			if !allowed {
				if promptElevatedModeConsent(profile, appDir) {
					if saveErr := saveElevatedConsent(profile, appDir); saveErr != nil {
						consentNote = "prompt=accepted-save-failed"
						messageBox(productName(profile), "无法保存管理员模式选择："+saveErr.Error(), mbOK|mbIconError)
						messageShown = true
					} else {
						allowed = true
						consentNote = "prompt=accepted"
					}
				} else {
					consentNote = "prompt=declined"
					messageShown = true
				}
			}
			if dir, dirErr := dataDir(profile); dirErr == nil {
				args := []any{"elevated mode: staying elevated", "hostNeedsElevation=" + strconv.FormatBool(hostNeedsElevation),
					"selfNeedsElevation=" + strconv.FormatBool(selfNeedsElevation), "elevatedConsent=" + strconv.FormatBool(allowed)}
				if consentNote != "" {
					args = append(args, consentNote)
				}
				if file := appendLog(dir, args...); file != nil {
					file.Close()
				}
			}
			if !allowed {
				os.Exit(exitElevated)
			}
		} else {
			var relaunchErr error
			if !hasArgument("--desktop-shell-relaunch") {
				relaunchErr = relaunchWithDesktopToken(appDir)
				if relaunchErr == nil {
					os.Exit(0)
				}
			} else {
				relaunchErr = errDesktopTokenElevated
			}
			desktopTokenElevated := errors.Is(relaunchErr, errDesktopTokenElevated)
			allowed = desktopTokenElevated && elevatedSessionAllowed(profile, appDir)
			if !allowed && desktopTokenElevated && desktopSessionSupportsElevated() {
				// 便携包没有安装程序：首次在 UAC 关闭 / 管理员桌面运行时在这里确认一次，
				// 同意后自动把当前目录加入兼容运行列表并继续启动。
				if promptElevatedSessionConsent(profile, appDir) {
					if saveErr := saveElevatedConsent(profile, appDir); saveErr != nil {
						consentNote = "prompt=accepted-save-failed"
						messageBox(productName(profile), "无法保存管理员会话兼容选择："+saveErr.Error(), mbOK|mbIconError)
						messageShown = true
					} else {
						allowed = true
						consentNote = "prompt=accepted"
					}
				} else {
					consentNote = "prompt=declined"
					messageShown = true
				}
			}
			if dir, dirErr := dataDir(profile); dirErr == nil {
				args := []any{"desktop relaunch:", relaunchErr, "elevatedConsent=" + strconv.FormatBool(allowed)}
				if consentNote != "" {
					args = append(args, consentNote)
				}
				if file := appendLog(dir, args...); file != nil {
					file.Close()
				}
			}
			if !allowed {
				if !messageShown {
					messageBox(productName(profile), "无法自动切换到普通用户权限。\n\n请重新运行新版安装程序；若检测到桌面无法降权，可阅读风险提示并选择兼容安装。普通电脑请确认 UAC 已开启，然后直接双击快捷方式。", mbOK|mbIconWarning)
				}
				os.Exit(exitElevated)
			}
		}
	} else if wantElevatedMode {
		// 普通权限的 keepWork 检测到「管理员模式」请求：当前进程没有管理员令牌，
		// 没法拉起/控制提权宿主（原来的表现是错误码 14 的 EACCES）。通过 ShellExecuteW
		// 的 runas 动词重新启动自己（触发 UAC，由用户确认）。这是显式 opt-in，
		// 不会在普通场景下打扰用户。
		if dir, dirErr := dataDir(profile); dirErr == nil {
			if file := appendLog(dir, "elevated mode: requesting UAC relaunch",
				"hostNeedsElevation="+strconv.FormatBool(hostNeedsElevation),
				"selfNeedsElevation="+strconv.FormatBool(selfNeedsElevation)); file != nil {
				file.Close()
			}
		}
		if relaunchErr := relaunchElevated(appDir); relaunchErr != nil {
			messageBox(productName(profile), "需要管理员权限才能启动当前配置的 WorkBuddy。\n\n请在弹出 UAC 提示时选择“是”，或以管理员身份运行 keepWork。\n\n详情："+relaunchErr.Error()+"\n\n（详见 native-launcher.log）", mbOK|mbIconError)
			os.Exit(exitElevated)
		}
		os.Exit(0)
	}

	// 旧版 WorkDaddy 还开着就先问一句：它占着 CDP/UI 端口，
	// 也让旧数据导入整轮跳过。用户确认后再继续启动。
	if !promptStopPreviousBrand(appDir, profile) {
		os.Exit(0)
	}

	mutex, alreadyRunning, err := acquireMutex(profile)
	if err != nil {
		messageBox(productName(profile), "无法创建启动锁："+err.Error(), mbOK|mbIconError)
		os.Exit(exitFailure)
	}
	if alreadyRunning && elevated && wantElevatedMode {
		// 管理员模式下，本实例是普通权限入口通过 UAC 拉起来的：普通实例在
		// ShellExecuteW 返回后才退出，可能还短暂持有启动锁。等它释放再取锁，
		// 否则这里会误判「已在运行」静默退出，用户看到 UAC 点了「是」却什么都没发生。
		for attempt := 0; attempt < 80 && alreadyRunning; attempt++ {
			_ = syscall.CloseHandle(mutex)
			time.Sleep(250 * time.Millisecond)
			mutex, alreadyRunning, err = acquireMutex(profile)
			if err != nil {
				messageBox(productName(profile), "无法创建启动锁："+err.Error(), mbOK|mbIconError)
				os.Exit(exitFailure)
			}
		}
	}
	defer syscall.CloseHandle(mutex)
	if alreadyRunning {
		os.Exit(0)
	}
	os.Exit(runNodeLauncher(appDir, profile))
}
