//go:build windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestStartupFailureMessagesPreserveFailureCategory(t *testing.T) {
	for _, item := range []struct {
		code int
		text string
	}{
		{3, "调试端口"}, {11, "权限"}, {12, "身份"}, {13, "保留"},
		{14, "异常退出"}, {15, "更新"}, {4, "启动失败"},
	} {
		message := startupFailureMessage(item.code)
		if !strings.Contains(message, item.text) || !strings.Contains(message, "native-launcher.log") {
			t.Fatalf("code %d lost category or log location: %s", item.code, message)
		}
		if strings.Contains(message, "管理员身份重试") {
			t.Fatal("startup guidance must not request privilege escalation")
		}
	}
}

func TestVersionedWorkBuddyInstallRoot(t *testing.T) {
	install := `D:\Program Files\WorkBuddy`
	stub := filepath.Join(install, "WorkBuddy.exe")
	for _, test := range []struct {
		name string
		path string
		want string
	}{
		{"stub", stub, install},
		{"versioned app", filepath.Join(install, "versions", "5.13.0", "WorkBuddy-app.exe"), install},
		{"other install", `E:\Portable\WorkBuddy\versions\5.13.0\WorkBuddy-app.exe`, ""},
		{"wrong app name", filepath.Join(install, "versions", "5.13.0", "WorkBuddyAI-app.exe"), ""},
		{"nested under versions", filepath.Join(install, "versions", "5.13.0", "nested", "WorkBuddy-app.exe"), ""},
		{"outside versions", filepath.Join(install, "bin", "WorkBuddy-app.exe"), ""},
	} {
		got := workBuddyInstallRoot(stub, test.path)
		if !samePath(got, test.want) {
			t.Errorf("%s: root=%q, want %q", test.name, got, test.want)
		}
	}
	if got := versionedWorkBuddyAppName(stub); !strings.EqualFold(got, "WorkBuddy-app.exe") {
		t.Errorf("versioned app name=%q", got)
	}
	if got := versionedWorkBuddyAppName(`D:\WorkBuddy\WorkBuddyAI.exe`); !strings.EqualFold(got, "WorkBuddyAI-app.exe") {
		t.Errorf("AI versioned app name=%q", got)
	}
}

func TestCallerAncestorsProtectsLauncherChain(t *testing.T) {
	// 100 = explorer / 200 = keepWork.exe（启动器）/ 300 = node（win-launcher.js）
	// 400 = 另一个无关 keepWork.exe（真正的陈旧启动器，允许被结束）
	records := []processRecord{
		{PID: 100, Name: "explorer.exe", ParentPID: 1},
		{PID: 200, Name: "keepWork.exe", ParentPID: 100},
		{PID: 300, Name: "node.exe", ParentPID: 200},
		{PID: 400, Name: "keepWork.exe", ParentPID: 100},
	}
	spared := callerAncestors(records, 300)
	for _, pid := range []uint32{300, 200, 100} {
		if !spared[pid] {
			t.Fatalf("caller chain PID %d is not protected: %v", pid, spared)
		}
	}
	if spared[400] {
		t.Fatal("unrelated launcher must stay terminable")
	}
	if len(callerAncestors(records, 0)) != 0 {
		t.Fatal("missing caller hint must protect nothing")
	}
	// 递归链不能把循环卡死，也不能把缺失记录当成保护对象。
	cyclic := []processRecord{{PID: 11, ParentPID: 12}, {PID: 12, ParentPID: 11}}
	if chain := callerAncestors(cyclic, 11); !chain[11] || !chain[12] || len(chain) != 2 {
		t.Fatalf("cycle handling changed: %v", chain)
	}
}

func TestProcessNameDiffersRequiresPositiveMismatch(t *testing.T) {
	for _, test := range []struct {
		name string
		want bool
	}{
		{"svchost.exe", true},
		{"System", true},
		{"node.exe", false},
		{"NODE.EXE", false},
		{"", false},
	} {
		if got := processNameDiffers(test.name, `C:\keepWork\scripts\runtime\node\node.exe`); got != test.want {
			t.Errorf("name %q: unrelated=%v, want %v", test.name, got, test.want)
		}
	}
	if processNameDiffers("node.exe", "") {
		t.Fatal("missing expected identity must stay fail-closed")
	}
}

func TestExactInspectionStillRejectsWrongPath(t *testing.T) {
	expectedPath := filepath.Join(t.TempDir(), filepath.Base(os.Args[0]))
	active, code, err := inspectExactProcess(os.Getpid(), expectedPath, "test")
	if active || code != exitIdentityMismatch || err == nil {
		t.Fatalf("wrong executable path accepted: active=%v code=%d err=%v", active, code, err)
	}
}

func TestProtectedMatchingProcessStillFailsClosed(t *testing.T) {
	active, code, err := inspectExactProcess(4, `C:\Windows\System32\System`, "test")
	if active || code != exitAccessDenied || err == nil {
		t.Fatalf("protected matching name accepted: active=%v code=%d err=%v", active, code, err)
	}
}

func TestLifecycleIgnoresRecycledSystemPID(t *testing.T) {
	// PID 4 is the protected System process, never a keepWork Node process.
	// Exercise the real Windows access-denied inspection without terminating it.
	t.Setenv("APPDATA", t.TempDir())
	appDir := t.TempDir()
	dir, err := dataDir(profileCN)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string]string{
		"watchdog.pid":          "4",
		".daemon.lock":          `{"pid":4}`,
		"account-data-sentinel": "preserve",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if code := stopLifecycle(profileCN, appDir, false, 0); code != 0 {
		t.Fatalf("stale PID for protected unrelated process blocks cleanup: %d", code)
	}
	for _, name := range []string{"watchdog.pid", ".daemon.lock"} {
		if _, err := os.Stat(filepath.Join(dir, name)); !os.IsNotExist(err) {
			t.Fatalf("stale %s remains: %v", name, err)
		}
	}
	if data, err := os.ReadFile(filepath.Join(dir, "account-data-sentinel")); err != nil || string(data) != "preserve" {
		t.Fatalf("unrelated data changed: %v", err)
	}
	if records, err := enumerateProcesses(); err != nil {
		t.Fatal(err)
	} else {
		for _, record := range records {
			if record.PID == 4 {
				return
			}
		}
		t.Fatal("System process disappeared")
	}
}

func TestLifecycleIgnoresRecycledReadablePID(t *testing.T) {
	t.Setenv("APPDATA", t.TempDir())
	dir, err := dataDir(profileCodeCN)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	// The test executable has a readable path but is not bundled Node.
	if err := os.WriteFile(filepath.Join(dir, ".daemon.lock"), []byte(fmt.Sprintf(`{"pid":%d}`, os.Getpid())), 0600); err != nil {
		t.Fatal(err)
	}
	if code := stopLifecycle(profileCodeCN, t.TempDir(), false, 0); code != 0 {
		t.Fatalf("recycled PID for unrelated readable process blocks cleanup: %d", code)
	}
	if _, err := os.Stat(filepath.Join(dir, ".daemon.lock")); !os.IsNotExist(err) {
		t.Fatalf("stale lock remains: %v", err)
	}
}
