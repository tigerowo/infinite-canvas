package repository

import (
	"regexp"
	"errors"
	"strings"

	"github.com/tigerowo/infinite-canvas/model"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// 新增的列在旧行中为 NULL。只补齐尚未处理的画布，保留正文和原时间戳。
func backfillCanvasSummaries(db *gorm.DB) error {
	fields := "title = json_extract(project_data, '$.title'), node_count = json_array_length(project_data, '$.nodes'), connection_count = json_array_length(project_data, '$.connections')"
	switch db.Dialector.Name() {
	case "mysql":
		fields = "title = JSON_UNQUOTE(JSON_EXTRACT(project_data, '$.title')), node_count = JSON_LENGTH(project_data, '$.nodes'), connection_count = JSON_LENGTH(project_data, '$.connections')"
	case "postgres":
		fields = "title = project_data::json->>'title', node_count = json_array_length(project_data::json->'nodes'), connection_count = json_array_length(project_data::json->'connections')"
	}
	return db.Exec("UPDATE canvas_projects SET " + fields + " WHERE deleted_at = '' AND node_count IS NULL").Error
}

func ListUserCanvasProjects(userID string) ([]model.CanvasProjectSummary, error) {
	db, err := DB()
	if err != nil {
		return nil, err
	}

	var projects []model.CanvasProjectSummary
	err = db.Model(&model.CanvasProject{}).
		Select("id", "title", "created_at", "updated_at", "node_count", "connection_count").
		Where("user_id = ? AND deleted_at = ''", strings.TrimSpace(userID)).
		Order("updated_at DESC").Find(&projects).Error
	return projects, err
}

func GetUserCanvasProject(userID, id, cachedAt string) (model.CanvasProject, error) {
	var project model.CanvasProject
	db, err := DB()
	if err != nil {
		return project, err
	}
	if cachedAt != "" {
		db = db.Select("id, CASE WHEN updated_at = ? THEN '' ELSE project_data END AS project_data", cachedAt)
	}
	err = db.Where("user_id = ? AND id = ? AND deleted_at = ''", userID, id).Find(&project).Error
	return project, err
}

func RenameUserCanvasProject(project model.CanvasProject, previous string) (bool, error) {
	db, err := DB()
	if err != nil {
		return false, err
	}
	// 读取和改名之间若已有其他保存，不能用旧正文覆盖它。
	result := db.Model(&project).Where("updated_at = ? AND deleted_at = ''", previous).
		Select("title", "project_data", "updated_at").UpdateColumns(project)
	return result.RowsAffected == 1, result.Error
}

func SaveUserCanvasProject(
	project model.CanvasProject, media *model.CanvasMedia,
) (model.CanvasProject, error) {
	project.UserID = strings.TrimSpace(project.UserID)
	project.ID = strings.TrimSpace(project.ID)
	err := mediaTx(project.UserID, func(tx *gorm.DB, refs map[string]string) error {
		return saveCanvasRow(tx, &project, refs, media)
	}, media)
	return project, err
}

func saveCanvasRow(db *gorm.DB, project *model.CanvasProject, refs map[string]string, media *model.CanvasMedia) error {
	var current model.CanvasProject
	err := db.Clauses(storageLock).First(
		&current,
		"user_id = ? AND id = ?",
		project.UserID,
		project.ID,
	).Error
	switch {
	case errors.Is(err, gorm.ErrRecordNotFound):
		err = db.Create(project).Error
	case err != nil:
		return err
	case current.DeletedAt != "" || current.UpdatedAt > project.UpdatedAt:
		*project = current
		if media != nil || current.DeletedAt != "" { return nil }
	case current.UpdatedAt != project.UpdatedAt || current.ProjectData != project.ProjectData:
		// 已锁定画布并校验版本，保留旧内容用于判断文件引用是否变化。
		err = db.Model(project).Select("title", "node_count", "connection_count", "project_data", "updated_at").UpdateColumns(project).Error
	}
	if err != nil { return err }
	if media == nil || !sameCanvasMedia(current, *project) {
		refs["canvas:"+project.UserID+":"+project.ID] = project.ProjectData
	}
	if media != nil && media.Session != "" { refs["undo:"+project.UserID+":"+media.Session] = "" }
	return nil
}

// 请求体已通过 JSON 校验，仅跳过节点的数字坐标和更新时间。
var canvasPosition = regexp.MustCompile(`^[-+0-9.eE]+,"y":[-+0-9.eE]+$`)

func sameCanvasMedia(a, b model.CanvasProject) bool {
	if a.ProjectData == b.ProjectData { return true }
	if strings.ContainsAny(a.UpdatedAt+b.UpdatedAt, "\\\"") { return false }
	ax, x, ok := strings.Cut(a.ProjectData, `"updatedAt":"`+a.UpdatedAt+`"`)
	ay, y, found := strings.Cut(b.ProjectData, `"updatedAt":"`+b.UpdatedAt+`"`)
	if !ok || !found || ax != ay { return false }
	for {
		px, nx, moreX := strings.Cut(x, "}")
		py, ny, moreY := strings.Cut(y, "}")
		if !moreX || !moreY { return x == y }
		x, y = nx, ny
		if px == py { continue }
		ax, vx, ok := strings.Cut(px, `"position":{"x":`)
		ay, vy, found := strings.Cut(py, `"position":{"x":`)
		if !ok || !found || ax != ay || !canvasPosition.MatchString(vx) || !canvasPosition.MatchString(vy) { return false }
		if x == y { return true }
	}
}

func SaveUserCanvasProjects(
	userID string,
	projects []model.CanvasProject,
) ([]model.CanvasProjectSummary, error) {
	err := mediaTx(userID, func(tx *gorm.DB, refs map[string]string) error {
		for _, project := range projects {
			project.UserID = userID
			if err := saveCanvasRow(tx, &project, refs, nil); err != nil { return err }
		}
		return nil
	})
	if err != nil { return nil, err }
	return ListUserCanvasProjects(userID)
}

func SoftDeleteUserCanvasProjects(
	userID string,
	ids []string, media model.CanvasMedia,
	deletedAt string,
) error {
	ids = uniqueTrimmedValues(ids...)
	if len(ids) == 0 {
		return nil
	}

	media.Held = nil
	userID = strings.TrimSpace(userID)
	return mediaTx(userID, func(tx *gorm.DB, refs map[string]string) error {
		records := make([]model.CanvasProject, len(ids))
		for i, id := range ids {
			records[i] = model.CanvasProject{
				UserID: userID, DeletedAt: deletedAt,
				CanvasProjectSummary: model.CanvasProjectSummary{ID: id, CreatedAt: deletedAt, UpdatedAt: deletedAt},
			}
			refs["canvas:"+userID+":"+id] = ""
		}
		if media.Session != "" { refs["undo:"+userID+":"+media.Session] = "" }
		return tx.Clauses(clause.OnConflict{
			Columns: []clause.Column{{Name: "user_id"}, {Name: "id"}},
			DoUpdates: clause.AssignmentColumns([]string{
				"title", "node_count", "connection_count", "project_data", "updated_at", "deleted_at",
			}),
		}).Create(&records).Error
	}, &media)
}

func CleanupDeletedCanvasProjects(before string) error {
	db, err := DB()
	if err != nil {
		return err
	}

	return db.Where(
		"deleted_at <> '' AND deleted_at < ?",
		before,
	).Delete(&model.CanvasProject{}).Error
}
