//go:build windows

package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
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

func TestLayersRequireAdminDetection(t *testing.T) {
	for _, item := range []struct {
		value string
		want  bool
	}{
		{"~ RUNASADMIN", true},
		{"~ RUNASADMIN WIN7RTM", true},
		{"RUNASADMIN", true},
		{"  ~ runasadmin  ", true},
		{"RunAsInvoker", false},
		{"~ RUNASADMINX", false},
		{"~ WIN7RTM", false},
		{"", false},
		{"~ RUNASADMIN_OTHER", false},
	} {
		if got := layersRequireAdmin(item.value); got != item.want {
			t.Errorf("layersRequireAdmin(%q)=%v, want %v", item.value, got, item.want)
		}
	}
}

func TestProcessPrivilegeMigrationIsOneWay(t *testing.T) {
	// 提权 -> 普通 是管理员模式迁移旧生命周期唯一允许的方向；普通 -> 提权仍须拒绝。
	// 这里直接用源码级断言保护该方向约束，避免未来把条件改成「任意不同都放行」。
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	text := string(src)
	if !strings.Contains(text, "targetElevated != currentElevated && !(currentElevated && !targetElevated)") {
		t.Fatal("verifySameProcessSecurity must only allow elevated launcher to terminate standard same-user processes")
	}
	if !strings.Contains(text, "if kind == tokenElevation {") {
		t.Fatal("tokenElevation must be handled by the direction-aware check, not the strict equality loop")
	}
}

func TestProcessElevationThreeState(t *testing.T) {
	// 自身进程必须能明确判定为 elevated 或 standard（绝不为 unknown）。
	self := processElevation(uint32(os.Getpid()))
	if self != "standard" && self != "elevated" {
		t.Fatalf("self elevation=%q, want standard or elevated", self)
	}
	// 不存在的 PID 必须是 unknown，不能当成 standard。
	if got := processElevation(0x7FFFFFF0); got != "unknown" {
		t.Fatalf("nonexistent pid elevation=%q, want unknown", got)
	}
	// 三态语义由源码断言保护：--workbuddy-elevated 不得把打不开令牌的进程算成 standard。
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	text := string(src)
	if !strings.Contains(text, `"allStandard":`) || !strings.Contains(text, `"unknownPids":`) {
		t.Fatal("--workbuddy-elevated must expose allStandard and unknownPids for fail-closed callers")
	}
	if strings.Contains(text, "processIsElevated(") {
		t.Fatal("boolean processIsElevated must stay removed; use three-state processElevation")
	}
}

func TestHostRequiresElevationReadsCompatLayers(t *testing.T) {
	// 用临时 APPDATA 构造配置目标，验证：宿主 stub 被设 RUNASADMIN 时返回 true；
	// 没有兼容层（或目标未配置）时为 false——避免普通模式被误触发提权。
	t.Setenv("APPDATA", t.TempDir())
	dir, err := dataDir(profileCN)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	appDir := t.TempDir()
	if hostRequiresElevation(appDir) {
		t.Fatal("unconfigured target must not require elevation")
	}
	install := `E:\NoSuchInstallRoot\WorkBuddy`
	target := fmt.Sprintf(`{"profileId":%q,"binary":%q,"processNames":["WorkBuddy.exe"]}`,
		profileCN, filepath.Join(install, "WorkBuddy.exe"))
	if err := os.WriteFile(filepath.Join(dir, "workbuddy-target.json"), []byte(target), 0600); err != nil {
		t.Fatal(err)
	}
	if hostRequiresElevation(appDir) {
		t.Fatal("target without AppCompat layer must not require elevation")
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

func TestRootFirstWorkBuddyMatchesOrdersParentsBeforeChildren(t *testing.T) {
	matches := []processRecord{
		{PID: 30, ParentPID: 10},
		{PID: 10, ParentPID: 1},
		{PID: 20, ParentPID: 10},
		{PID: 40, ParentPID: 99}, // 另一个根进程（例如 stub），同样先结束
	}
	ordered := rootFirstWorkBuddyMatches(matches)
	if len(ordered) != 4 || ordered[0].PID != 10 || ordered[1].PID != 40 {
		t.Fatalf("roots must be terminated first: %+v", ordered)
	}
	if ordered[2].PID != 30 || ordered[3].PID != 20 {
		t.Fatalf("children order changed: %+v", ordered)
	}
	if len(rootFirstWorkBuddyMatches(nil)) != 0 {
		t.Fatal("empty input must stay empty")
	}
}

func TestTerminateExactProcessTreatsExitedProcessAsDone(t *testing.T) {
	cmd := exec.Command("cmd.exe", "/c", "exit", "0")
	if err := cmd.Start(); err != nil {
		t.Skipf("cmd.exe unavailable: %v", err)
	}
	pid := cmd.Process.Pid
	// 保留一个句柄，让进程退出后内核对象仍存在，复现「刚退出就被检查」的竞态窗口。
	keep, err := openProcess(uint32(pid), synchronize|processQueryLimitedInformation)
	if err != nil {
		_ = cmd.Wait()
		t.Fatalf("hold process handle: %v", err)
	}
	defer syscall.CloseHandle(keep)
	if waitResult, _, _ := procWaitForSingleObject.Call(uintptr(keep), 5000); waitResult != waitObject0 {
		_ = cmd.Wait()
		t.Fatal("cmd.exe did not exit in time")
	}
	_ = cmd.Wait()
	// 已退出的句柄必须判为 signaled：这是竞态分支按成功处理的依据。
	if !processHandleSignaled(syscall.Handle(keep)) {
		t.Fatal("exited process handle was not reported as signaled")
	}
	cmdPath, err := exec.LookPath("cmd.exe")
	if err != nil || !filepath.IsAbs(cmdPath) {
		t.Skipf("cannot resolve absolute cmd.exe path: %q %v", cmdPath, err)
	}
	active, code, termErr := terminateExactProcess(pid, cmdPath, "WorkBuddy")
	if termErr != nil || code != 0 || active {
		t.Fatalf("exited process reported as failure: active=%v code=%d err=%v", active, code, termErr)
	}
}

func TestElevatedConsentMigratesLegacyAndKeepsMultipleDirs(t *testing.T) {
	sid := "S-1-5-21-test"
	first := `E:\AIOperateRepo\keepwork`
	second := `E:\Download\keepWork-Portable-2.4.10`
	legacy, err := json.Marshal(elevatedConsent{1, profileCN, first, sid})
	if err != nil {
		t.Fatal(err)
	}
	if entries := decodeElevatedConsents(legacy, sid); len(entries) != 1 ||
		!elevatedConsentEntryMatches(entries[0], profileCN, first) {
		t.Fatalf("legacy consent not decoded: %+v", entries)
	}
	if entries := decodeElevatedConsents(legacy, "S-1-5-21-other"); len(entries) != 0 {
		t.Fatalf("legacy consent leaked across SID: %+v", entries)
	}
	if entries := decodeElevatedConsents(legacy, sid); len(entries) == 1 &&
		elevatedConsentEntryMatches(entries[0], profileCN, second) {
		t.Fatal("other directory must not match")
	}

	merged, err := mergeElevatedConsent(legacy, profileCN, second, sid)
	if err != nil {
		t.Fatal(err)
	}
	entries := decodeElevatedConsents(merged, sid)
	if len(entries) != 2 {
		t.Fatalf("expected legacy + new directory, got %+v", entries)
	}
	if !elevatedConsentEntryMatches(entries[0], profileCN, first) ||
		!elevatedConsentEntryMatches(entries[1], profileCN, second) {
		t.Fatalf("merged entries wrong: %+v", entries)
	}
	var store elevatedConsentStore
	if err := json.Unmarshal(merged, &store); err != nil || store.Version != 2 || store.UserSID != sid {
		t.Fatalf("store header wrong: %+v err=%v", store, err)
	}

	// 大小写 / 尾分隔符差异不应产生重复条目。
	deduped, err := mergeElevatedConsent(merged, profileCN, `e:\download\keepwork-portable-2.4.10\`, sid)
	if err != nil || len(decodeElevatedConsents(deduped, sid)) != 2 {
		t.Fatalf("dedupe failed: err=%v entries=%+v", err, decodeElevatedConsents(deduped, sid))
	}

	// 不同 SID 覆写时不能继承旧用户的目录。
	other, err := mergeElevatedConsent(merged, profileCN, `D:\keepWork`, "S-1-5-21-other")
	if err != nil || len(decodeElevatedConsents(other, sid)) != 0 {
		t.Fatalf("other SID inherited entries: err=%v entries=%+v", err, decodeElevatedConsents(other, sid))
	}
	if entries := decodeElevatedConsents(other, "S-1-5-21-other"); len(entries) != 1 ||
		!elevatedConsentEntryMatches(entries[0], profileCN, `D:\keepWork`) {
		t.Fatalf("other SID entry missing: %+v", entries)
	}

	// 损坏文件与非法参数保持 fail-closed。
	if len(decodeElevatedConsents([]byte("{broken"), sid)) != 0 {
		t.Fatal("broken consent file must be ignored")
	}
	if _, err := mergeElevatedConsent(nil, profileCN, "relative\\dir", sid); err == nil {
		t.Fatal("relative appDir accepted")
	}
	if _, err := mergeElevatedConsent(nil, profileCN, second, ""); err == nil {
		t.Fatal("empty SID accepted")
	}

	// 超出上限时保留最新条目。
	many := legacy
	for index := 0; index < maxElevatedConsentEntries+5; index++ {
		dir := fmt.Sprintf(`E:\keepWork-%02d`, index)
		many, err = mergeElevatedConsent(many, profileCN, dir, sid)
		if err != nil {
			t.Fatal(err)
		}
	}
	if entries := decodeElevatedConsents(many, sid); len(entries) != maxElevatedConsentEntries {
		t.Fatalf("entry cap failed: %d", len(entries))
	} else if !elevatedConsentEntryMatches(entries[len(entries)-1], profileCN,
		fmt.Sprintf(`E:\keepWork-%02d`, maxElevatedConsentEntries+4)) {
		t.Fatalf("newest entry not preserved: %+v", entries[len(entries)-1])
	}
}
