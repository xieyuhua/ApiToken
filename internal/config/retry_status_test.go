package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestRetryStatusNilVsEmpty 锁定 retry_status 的三态语义：
// 未配置（nil）取默认值；显式空列表表示「不重试」；有值则原样生效。
// 空列表若被默认值覆盖，设置页「取消勾选全部状态码 → 保存」就成了静默无效操作。
func TestRetryStatusNilVsEmpty(t *testing.T) {
	cases := []struct {
		name string
		body string // routing 段附加内容（可为空表示整段不写）
		want []int
	}{
		{"未配置取默认值", "", defaultRetryStatusForTest()},
		{"显式空列表保持为空", "  retry_status: []\n", nil},
		{"显式值原样生效", "  retry_status: [429, 500]\n", []int{429, 500}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			body := "server:\n  data_dir: " + filepath.Join(dir, "data") + "\n"
			if tc.body != "" {
				body += "routing:\n" + tc.body
			}
			cfg, err := Load(writeCfg(t, dir, body))
			if err != nil {
				t.Fatalf("Load 失败: %v", err)
			}
			got := cfg.RT().RetryStatus
			if len(got) != len(tc.want) {
				t.Fatalf("retry_status = %v，期望 %v", got, tc.want)
			}
			for i := range got {
				if got[i] != tc.want[i] {
					t.Fatalf("retry_status = %v，期望 %v", got, tc.want)
				}
			}
		})
	}
}

// TestSaveEmptyRetryStatusRoundTrip 空列表写回后重新加载仍为空：
// 序列化必须写成 `retry_status: []`，字段缺失会被当成「未配置」而复活默认值。
func TestSaveEmptyRetryStatusRoundTrip(t *testing.T) {
	dir := t.TempDir()
	p := writeCfg(t, dir, "server:\n  data_dir: "+filepath.Join(dir, "data")+"\n")
	cfg, err := Load(p)
	if err != nil {
		t.Fatalf("Load 失败: %v", err)
	}
	rt := cfg.RT().Clone()
	rt.RetryStatus = nil // 用户在设置页清空
	cfg.ApplyRuntime(rt)
	if err := Save(cfg); err != nil {
		t.Fatalf("Save 失败: %v", err)
	}

	raw, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "retry_status: []") {
		t.Fatalf("应显式写出空列表:\n%s", raw)
	}
	reloaded, err := Load(p)
	if err != nil {
		t.Fatalf("重新 Load 失败: %v", err)
	}
	if got := reloaded.RT().RetryStatus; len(got) != 0 {
		t.Fatalf("清空后的 retry_status 重新加载应仍为空，实际 %v", got)
	}
}

// defaultRetryStatusForTest 与 applyDefaults 中写死的默认值保持一致。
// 这里刻意复制一份而不是从实现里导出：默认值变更时测试应当失败并提醒同步。
func defaultRetryStatusForTest() []int {
	return []int{408, 409, 425, 429, 500, 502, 503, 504, 529}
}
