package gateway_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/xieyuhua/apitoken/internal/model"
)

// TestChannelUpdateKeepsStats 回归：界面上「编辑渠道 → 保存」不能把该渠道的累计统计清零。
//
// 渠道编辑请求体只包含配置字段（前端不回传 stats），Store.Upsert 若直接用请求体
// 覆盖内存中的渠道，每次保存都会把请求数 / token 归零，并随 gateway.json 落盘。
func TestChannelUpdateKeepsStats(t *testing.T) {
	mock := newMock(false)
	defer mock.srv.Close()
	h := newTestGateway(t, []model.Channel{
		{ID: "c1", Name: "原渠道", BaseURL: mock.srv.URL + "/v1", APIKey: "k",
			Models: []string{"mock-chat"}, Priority: 1, Weight: 1, Enabled: true},
	})

	// 产生一次成功请求，渠道统计应有数据
	if rec := post(t, h, "/v1/chat/completions", `{"model":"mock-chat","messages":[]}`); rec.Code != http.StatusOK {
		t.Fatalf("请求失败: %d %s", rec.Code, rec.Body.String())
	}
	readStats := func() model.Stats {
		t.Helper()
		rec := adminDo(t, h, "adm-test", http.MethodGet, "/admin/stats", "")
		var snap struct {
			Channels []model.ChannelStat `json:"channels"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &snap); err != nil {
			t.Fatalf("解析统计失败: %v", err)
		}
		for _, c := range snap.Channels {
			if c.ID == "c1" {
				return c.Stats
			}
		}
		t.Fatal("未找到渠道 c1")
		return model.Stats{}
	}
	before := readStats()
	if before.Requests != 1 || before.PromptTokens != 11 {
		t.Fatalf("前置条件不满足，渠道统计 = %+v", before)
	}

	// 与前端 saveChannel() 一致：PUT 只带配置字段，不带 stats / created_at
	body := `{"id":"c1","name":"改名后的渠道","base_url":"` + mock.srv.URL + `/v1",` +
		`"api_key":"","models":["mock-chat"],"auth_style":"bearer","auth_header":"",` +
		`"priority":1,"weight":1,"timeout_sec":0,"proxy_url":"","enabled":true,"note":""}`
	if rec := adminDo(t, h, "adm-test", http.MethodPut, "/admin/channels/c1", body); rec.Code != http.StatusOK {
		t.Fatalf("更新渠道失败: %d %s", rec.Code, rec.Body.String())
	}

	after := readStats()
	if after.Requests != before.Requests || after.Success != before.Success ||
		after.PromptTokens != before.PromptTokens || after.CompletionTokens != before.CompletionTokens {
		t.Fatalf("保存渠道后统计被清零: before=%+v after=%+v", before, after)
	}

	// 名称确实被更新（确认不是整次请求都没生效）
	rec := adminDo(t, h, "adm-test", http.MethodGet, "/admin/channels/c1", "")
	var got struct {
		Name string `json:"name"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || got.Name != "改名后的渠道" {
		t.Fatalf("渠道名称未更新: %s", rec.Body.String())
	}
}

// TestGetChannelMasksKey 回归：单渠道详情默认脱敏，与列表接口一致；`?reveal=1` 才返回明文。
func TestGetChannelMasksKey(t *testing.T) {
	h := newTestGateway(t, []model.Channel{
		{ID: "c1", Name: "渠道", BaseURL: "https://example.com/v1", APIKey: "sk-super-secret-key",
			Models: []string{"m"}, Priority: 1, Weight: 1, Enabled: true},
	})

	rec := adminDo(t, h, "adm-test", http.MethodGet, "/admin/channels/c1", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("详情接口异常: %d", rec.Code)
	}
	if strings.Contains(rec.Body.String(), "sk-super-secret-key") {
		t.Fatalf("默认应返回脱敏密钥: %s", rec.Body.String())
	}
	var ch model.Channel
	if err := json.Unmarshal(rec.Body.Bytes(), &ch); err != nil {
		t.Fatalf("解析失败: %v", err)
	}
	if ch.APIKey != model.MaskSecret("sk-super-secret-key") {
		t.Fatalf("脱敏结果不对: %q", ch.APIKey)
	}

	rec = adminDo(t, h, "adm-test", http.MethodGet, "/admin/channels/c1?reveal=1", "")
	if !strings.Contains(rec.Body.String(), "sk-super-secret-key") {
		t.Fatalf("reveal=1 应返回明文: %s", rec.Body.String())
	}
}

// TestSettingsClearRetryStatus 回归：把所有重试状态码取消勾选并保存，必须真的存成空列表，
// 且写回配置文件后重新加载不被默认值覆盖。
func TestSettingsClearRetryStatus(t *testing.T) {
	h, _ := newSettingsGateway(t)

	// 先确认默认有重试码
	rec := adminDo(t, h, "adm-old", http.MethodGet, "/admin/settings", "")
	var view struct {
		Settings struct {
			RetryStatus []int `json:"retry_status"`
		} `json:"settings"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatalf("解析设置失败: %v", err)
	}
	if len(view.Settings.RetryStatus) == 0 {
		t.Fatal("前置条件不满足：默认应有重试状态码")
	}

	// 提交空数组
	if rec := adminDo(t, h, "adm-old", http.MethodPost, "/admin/settings", `{"retry_status":[]}`); rec.Code != http.StatusOK {
		t.Fatalf("保存失败: %d %s", rec.Code, rec.Body.String())
	}
	rec = adminDo(t, h, "adm-old", http.MethodGet, "/admin/settings", "")
	_ = json.Unmarshal(rec.Body.Bytes(), &view)
	if len(view.Settings.RetryStatus) != 0 {
		t.Fatalf("清空后 retry_status 应为空，实际 %v", view.Settings.RetryStatus)
	}

	// 未提交该字段时保持现状（不因空数组语义误伤旧客户端）
	if rec := adminDo(t, h, "adm-old", http.MethodPost, "/admin/settings", `{"max_attempts":2}`); rec.Code != http.StatusOK {
		t.Fatalf("保存失败: %s", rec.Body.String())
	}
	rec = adminDo(t, h, "adm-old", http.MethodGet, "/admin/settings", "")
	_ = json.Unmarshal(rec.Body.Bytes(), &view)
	if len(view.Settings.RetryStatus) != 0 {
		t.Fatalf("未提交 retry_status 时不应发生变化: %v", view.Settings.RetryStatus)
	}
}

// TestRequestIDSanitized 回归：客户端自带 X-Request-Id 必须清洗（剔除控制字符、限长），
// 否则会被原样写进日志与响应头。
func TestRequestIDSanitized(t *testing.T) {
	mock := newMock(false)
	defer mock.srv.Close()
	h := newTestGateway(t, []model.Channel{
		{ID: "c1", Name: "渠道", BaseURL: mock.srv.URL + "/v1", APIKey: "k",
			Models: []string{"mock-chat"}, Priority: 1, Weight: 1, Enabled: true},
	})

	long := strings.Repeat("a", 500)
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions",
		strings.NewReader(`{"model":"mock-chat","messages":[]}`))
	req.Header.Set("Authorization", "Bearer sk-test")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Request-Id", "ab\r\ncd"+long)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("请求失败: %d", rec.Code)
	}
	got := rec.Header().Get("X-Request-Id")
	if strings.ContainsAny(got, "\r\n") {
		t.Fatalf("响应头不应含控制字符: %q", got)
	}
	if len([]rune(got)) > 128 {
		t.Fatalf("请求 ID 应被限长，实际 %d 字符", len([]rune(got)))
	}
	if !strings.HasPrefix(got, "abcd") {
		t.Fatalf("控制字符剔除后应保留可见内容: %q", got)
	}
}
