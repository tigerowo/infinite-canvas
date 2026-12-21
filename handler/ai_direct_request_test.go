package handler

import (
	"strings"
	"testing"
)

func TestPrepareDirectAIRequestRejectsMediaData(t *testing.T) {
	_, err := prepareDirectAIRequest(directAIRequestInput{
		Channel:  directAIChannelInput{Protocol: "apimart", BaseURL: "https://api.apimart.ai"},
		Model:    "bytedance/seedance-2",
		Endpoint: "/videos",
		Body:     map[string]any{"image": "data:image/png;base64,AAAA"},
	})
	if err == nil || !strings.Contains(err.Error(), "参考文件不能传给参数转译接口") {
		t.Fatalf("unexpected error: %v", err)
	}
}

func testDirectRecord(t *testing.T, value any) map[string]any {
	t.Helper()
	record, ok := value.(map[string]any)
	if !ok {
		t.Fatalf("expected object, got %#v", value)
	}
	return record
}
