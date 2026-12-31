package router

import (
	"encoding/json"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/tigerowo/infinite-canvas/config"
	"github.com/tigerowo/infinite-canvas/repository"
	"github.com/tigerowo/infinite-canvas/service"
	"gorm.io/gorm"
)

func TestCanvasProjectReads(t *testing.T) {
	old := config.Cfg
	defer func() { config.Cfg = old }()
	config.Cfg = config.Config{StorageDriver: "sqlite", DatabaseDSN: ":memory:", JWTSecret: "test"}
	api := New()
	user, err := service.Register(uuid.NewString(), "test")
	if err != nil {
		t.Fatal(err)
	}
	other, err := service.Register(uuid.NewString(), "test")
	if err != nil {
		t.Fatal(err)
	}

	request := func(token, path, body string, success bool) string {
		t.Helper()
		method := "GET"
		if body != "" {
			method = "POST"
		}
		req := httptest.NewRequest(method, "/api/v1/canvas/projects"+path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		api.ServeHTTP(w, req)
		var result struct {
			Code int
			Data json.RawMessage
		}
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil || (result.Code == 0) != success || !success && string(result.Data) != "null" {
			t.Fatalf("%s %s: %s", method, path, w.Body.String())
		}
		return string(result.Data)
	}
	const a = `{"id":"a","title":"甲","createdAt":"1","updatedAt":"2","nodes":[{"metadata":{"prompt":"private-A"}}],"connections":[],"chatSessions":[]}`
	const b = `{"id":"b","title":"乙","createdAt":"1","updatedAt":"3","nodes":[{},{}],"connections":[{}],"chatSessions":[{"text":"private-B"}],"agentConfig":{"model":"secret"}}`
	request(user.Token, "", `{"data":`+a+`,"ack":true}`, true)
	db, err := repository.DB()
	if err != nil {
		t.Fatal(err)
	}
	var lists []string
	const probe = "test:canvas-list"
	if err := db.Callback().Query().After("gorm:query").Register(probe, func(tx *gorm.DB) {
		if tx.Statement.Table == "canvas_projects" && tx.Statement.ReflectValue.Kind() == reflect.Slice {
			lists = append(lists, tx.Statement.SQL.String())
		}
	}); err != nil {
		t.Fatal(err)
	}
	defer db.Callback().Query().Remove(probe)
	sync := request(user.Token, "/sync", `{"projects":[`+b+`]}`, true)
	list := request(user.Token, "", "", true)
	if len(lists) != 2 {
		t.Fatalf("expected two list queries, got %v", lists)
	}
	for _, query := range lists {
		t.Log(query)
		if strings.Contains(query, "project_data") || strings.Contains(query, "*") ||
			!strings.Contains(query, "node_count") || !strings.Contains(query, "connection_count") {
			t.Fatal("list must read summary columns only")
		}
	}
	for name, data := range map[string]string{"sync": sync, "list": list} {
		var rows []map[string]any
		if json.Unmarshal([]byte(data), &rows) != nil || len(rows) != 2 || len(rows[0]) != 6 || len(rows[1]) != 6 ||
			rows[0]["id"] != "b" || rows[0]["title"] != "乙" || rows[0]["nodeCount"] != 2.0 || rows[0]["connectionCount"] != 1.0 ||
			rows[0]["updatedAt"] != "3" || rows[0]["createdAt"] != "1" || rows[1]["id"] != "a" || strings.Contains(data, "private") {
			t.Errorf("%s returned unexpected summaries: %s", name, data)
		}
	}
	if request(user.Token, "/a", "", true) != a || request(user.Token, "/b", "", true) != b {
		t.Fatal("wrong project detail")
	}
	request("", "/a", "", false)
	request(other.Token, "/a", "", false)
	if request(other.Token, "", "", true) != "[]" {
		t.Fatal("other account saw projects")
	}
	request(user.Token, "", `{"data":{"id":"a","createdAt":"1","updatedAt":"4","title":"summary","nodeCount":0,"connectionCount":0}}`, false)
	if request(user.Token, "/a", "", true) != a {
		t.Fatal("summary replaced full content")
	}
	rename := `{"title":"改名","updatedAt":"5"}`
	request(other.Token, "/a/rename", rename, false)
	stale, err := repository.GetUserCanvasProject(user.User.ID, "a", "")
	if err != nil {
		t.Fatal(err)
	}
	request(other.Token, "", `{"data":`+a+`}`, true)
	request(user.Token, "/a/rename", `{"title":"旧版","updatedAt":"1"}`, false)
	if result := request(user.Token, "/a/rename", rename, true); result != `{"connectionCount":0,"nodeCount":1,"previous":"2","updatedAt":"5"}` {
		t.Fatalf("rename returned %s", result)
	}
	stale.UpdatedAt = "6"
	if ok, err := repository.RenameUserCanvasProject(stale, "2"); err != nil || ok || request(other.Token, "/a", "", true) != a {
		t.Fatal("rename overwrote a concurrent edit or a different owner", err)
	}
	request(user.Token, "", `{"data":`+a+`}`, true)
	renamed := request(user.Token, "/a", "", true)
	if !strings.Contains(renamed, "private-A") || !strings.Contains(renamed, `"autoTitlePending":false`) ||
		!strings.Contains(request(user.Token, "", "", true), `"title":"改名"`) {
		t.Fatal("rename lost content or accepted a stale save")
	}
	request(user.Token, "", `{"data":{"id":"b","title":"空画布","createdAt":"1","updatedAt":"6","nodes":[],"connections":[],"nodeCount":99,"connectionCount":99}}`, true)
	var rows []map[string]any
	if json.Unmarshal([]byte(request(user.Token, "", "", true)), &rows) != nil || len(rows) != 2 ||
		rows[0]["title"] != "空画布" || rows[0]["nodeCount"] != 0.0 || rows[0]["connectionCount"] != 0.0 {
		t.Fatalf("stale summary after clearing: %v", rows)
	}
	request(user.Token, "/delete", `{"ids":["b"]}`, true)
	request(user.Token, "/b", "", false)
	request(user.Token, "/b/rename", rename, false)
	if data := request(user.Token, "/sync", `{"projects":[`+b+`]}`, true); strings.Contains(data, `"id":"b"`) {
		t.Fatal("deleted project reappeared")
	}
}
