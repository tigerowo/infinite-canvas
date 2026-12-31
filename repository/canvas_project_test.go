package repository

import (
	"testing"

	"github.com/tigerowo/infinite-canvas/model"
	"gorm.io/gorm"
)

func TestBackfillCanvasSummaries(t *testing.T) {
	db, err := gorm.Open(dialector("sqlite", ":memory:"))
	if err != nil {
		t.Fatal(err)
	}
	conn, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := db.AutoMigrate(&model.CanvasProject{}); err != nil {
		t.Fatal(err)
	}
	const raw = `{"title":"原名","nodes":[{},{}],"connections":[{}],"chatSessions":[{"text":"保留"}]}`
	for _, user := range []string{"a", "b"} {
		if err := db.Exec("INSERT INTO canvas_projects(user_id,id,project_data,created_at,updated_at) VALUES(?, 'old', ?, '1','2')", user, raw).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Exec("INSERT INTO canvas_projects(user_id,id,project_data,deleted_at) VALUES('a','gone','','3')").Error; err != nil {
		t.Fatal(err)
	}
	if err := backfillCanvasSummaries(db); err != nil {
		t.Fatal(err)
	}
	var rows []model.CanvasProject
	if err := db.Where("id = 'old'").Find(&rows).Error; err != nil || len(rows) != 2 {
		t.Fatal(err, rows)
	}
	for _, p := range rows {
		if p.Title != "原名" || p.NodeCount != 2 || p.ConnectionCount != 1 || p.ProjectData != raw || p.CreatedAt != "1" || p.UpdatedAt != "2" {
			t.Fatal(p)
		}
	}
	if err := db.Exec("UPDATE canvas_projects SET title='新名',node_count=0 WHERE user_id='a' AND id='old'").Error; err != nil {
		t.Fatal(err)
	}
	if err := backfillCanvasSummaries(db); err != nil {
		t.Fatal(err)
	}
	var p model.CanvasProject
	if err := db.First(&p, "user_id='a' AND id='old'").Error; err != nil || p.Title != "新名" || p.NodeCount != 0 {
		t.Fatal(err, p)
	}
}
