package model

type CanvasProjectSummary struct {
	ID              string `json:"id" gorm:"primaryKey"`
	Title           string `json:"title"`
	CreatedAt       string `json:"createdAt" gorm:"size:64"`
	UpdatedAt       string `json:"updatedAt" gorm:"index:idx_canvas_projects_user_deleted_updated,priority:3"`
	NodeCount       int    `json:"nodeCount"`
	ConnectionCount int    `json:"connectionCount"`
}

type CanvasProject struct {
	UserID          string `json:"userId" gorm:"primaryKey;index:idx_canvas_projects_user_deleted_updated,priority:1"`
	CanvasProjectSummary
	ProjectData     string `json:"projectData"`
	DeletedAt       string `json:"deletedAt" gorm:"not null;default:'';index:idx_canvas_projects_deleted_at;index:idx_canvas_projects_user_deleted_updated,priority:2"`
}
