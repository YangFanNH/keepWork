//go:build windows

package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf16"
	"unsafe"
)

func TestReadTrayUiPortValidatesProfileAndCandidates(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "ui-port.json")

	write := func(text string) {
		t.Helper()
		if err := os.WriteFile(file, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	write(`{"profileId":"workbuddy-cn","port":47832}`)
	if got := readTrayUiPort(file, profileCN); got != 47832 {
		t.Fatalf("valid persisted port=%d, want 47832", got)
	}
	if got := readTrayUiPort(file, profileAI); got != 0 {
		t.Fatalf("profile mismatch must be rejected, got %d", got)
	}
	write(`{"profileId":"workbuddy-cn","port":17832}`)
	if got := readTrayUiPort(file, profileCN); got != 17832 {
		t.Fatalf("fallback candidate port=%d, want 17832", got)
	}
	// 不在当前 profile 候选列表里的端口（例如其它 profile 的默认端口）必须拒绝，
	// 否则 ui-port.json 被写坏时托盘会一直请求错误端口。
	write(`{"profileId":"workbuddy-cn","port":47833}`)
	if got := readTrayUiPort(file, profileCN); got != 0 {
		t.Fatalf("non-candidate port must be rejected, got %d", got)
	}
	write(`{"profileId":"workbuddy-cn","port":80}`)
	if got := readTrayUiPort(file, profileCN); got != 0 {
		t.Fatalf("out-of-range port must be rejected, got %d", got)
	}
	write("not json")
	if got := readTrayUiPort(file, profileCN); got != 0 {
		t.Fatalf("malformed file must be rejected, got %d", got)
	}
	if got := readTrayUiPort(filepath.Join(dir, "missing.json"), profileCN); got != 0 {
		t.Fatalf("missing file must be rejected, got %d", got)
	}
}

func TestTrayDefaultPortsAndCandidates(t *testing.T) {
	for _, item := range []struct {
		profile string
		port    int
		host    string
	}{
		{profileCN, 47832, "WorkBuddy"},
		{profileAI, 47833, "WorkBuddy AI"},
		{profileCodeCN, 47834, "CodeBuddy CN"},
		{profileCodeIntl, 47835, "CodeBuddy"},
	} {
		if got := trayDefaultPort(item.profile); got != item.port {
			t.Errorf("trayDefaultPort(%s)=%d, want %d", item.profile, got, item.port)
		}
		if got := trayHostName(item.profile); got != item.host {
			t.Errorf("trayHostName(%s)=%q, want %q", item.profile, got, item.host)
		}
		candidates := trayUiPortCandidates(item.profile)
		if len(candidates) != 4 || candidates[0] != item.port {
			t.Errorf("trayUiPortCandidates(%s)=%v", item.profile, candidates)
		}
	}
}

func TestTrayTooltipAndTipCopy(t *testing.T) {
	if got := trayDefaultTooltip("keepWork"); got != "keepWork" {
		t.Fatalf("default tooltip=%q", got)
	}
	if got := trayVersionedTooltip("keepWork", "v2.8.2"); got != "keepWork 2.8.2" {
		t.Fatalf("versioned tooltip=%q", got)
	}
	if got := trayVersionedTooltip("", " "); got != "keepWork" {
		t.Fatalf("empty brand/version tooltip=%q", got)
	}
	var dst [8]uint16
	copyTrayTip(dst[:], "abcdefghijkl")
	if dst[7] != 0 {
		t.Fatalf("tooltip must stay null-terminated, got %v", dst)
	}
	decoded := utf16.Decode(dst[:7])
	if len(decoded) != 7 {
		t.Fatalf("tooltip truncated length=%d", len(decoded))
	}
	var big [16]uint16
	copyTrayTip(big[:], "keepWork")
	if got := string(utf16.Decode(big[:8])); got != "keepWork" || big[8] != 0 {
		t.Fatalf("tooltip copy got %q / terminator=%d", got, big[8])
	}
}

func TestTrayNotifyIconDataLayout(t *testing.T) {
	// Win32 NOTIFYICONDATAW（Vista+）在 amd64 下固定 976 字节；字段顺序/对齐漂移
	// 会让 cbSize 校验失败，Shell_NotifyIconW 静默返回 FALSE 托盘图标不出现。
	if size := unsafe.Sizeof(trayNotifyIconDataW{}); size != 976 {
		t.Fatalf("NOTIFYICONDATAW size=%d, want 976", size)
	}
}

func TestTraySourceWiring(t *testing.T) {
	traySrc, err := os.ReadFile("tray.go")
	if err != nil {
		t.Fatal(err)
	}
	text := string(traySrc)
	for _, needle := range []string{
		"Shell_NotifyIconW",
		"TaskbarCreated",
		"/api/console/open",
		"/api/client/activate",
		"--stop-lifecycle",
		"X-KeepWork-Token",
		"acquireMutex(\"tray-\" + profile)",
		"trayMsgExternalQuit",
		"requestTrayQuit",
		"关闭 \"+t.brand",
		"closeConsoleWindows",
		"trayConsoleCloseTitle",
		"trayWMClose",
	} {
		if !strings.Contains(text, needle) {
			t.Errorf("tray.go missing %q", needle)
		}
	}
	if strings.Contains(text, "打开数据目录") || strings.Contains(text, "openDataDir") {
		t.Error("tray menu must not expose 打开数据目录 anymore")
	}
	mainSrc, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	mainText := string(mainSrc)
	if !strings.Contains(mainText, "if hasArgument(\"--tray\")") || !strings.Contains(mainText, "return true, runTray(appDir, profile)") {
		t.Fatal("main.go helperMain must dispatch --tray to runTray")
	}
	if !strings.Contains(mainText, "if hasArgument(\"--tray-quit\")") || !strings.Contains(mainText, "return true, requestTrayQuit(appDir, profile)") {
		t.Fatal("main.go helperMain must dispatch --tray-quit to requestTrayQuit")
	}
}

func TestTrayMessageLoopPinnedToWindowThread(t *testing.T) {
	// Win32 窗口属于创建它的 OS 线程：CreateWindowExW 与 GetMessageW 必须跑在
	// 同一线程，否则托盘回调消息（左键/右键菜单/退出）永远没人处理，表现为
	// 图标可见但点击完全失灵。Go goroutine 会跨线程迁移，必须 LockOSThread。
	traySrc, err := os.ReadFile("tray.go")
	if err != nil {
		t.Fatal(err)
	}
	text := string(traySrc)
	lockAt := strings.Index(text, "runtime.LockOSThread()")
	initAt := strings.Index(text, "t.initWindow()")
	loopAt := strings.Index(text, "t.messageLoop()")
	if lockAt < 0 {
		t.Fatalf("tray.go must pin the message loop with runtime.LockOSThread (lock=%d)", lockAt)
	}
	if !strings.Contains(text, "defer runtime.UnlockOSThread()") {
		t.Fatal("tray.go must defer runtime.UnlockOSThread() after LockOSThread")
	}
	if !(lockAt < initAt && initAt < loopAt) {
		t.Fatalf("LockOSThread must happen before initWindow -> messageLoop (lock=%d init=%d loop=%d)", lockAt, initAt, loopAt)
	}
	if !strings.Contains(text, "\"runtime\"") {
		t.Fatal("tray.go must import runtime")
	}
}
