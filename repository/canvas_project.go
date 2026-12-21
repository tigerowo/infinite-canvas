package repository

import (
	"regexp"
	"errors"
	"strings"

	"github.com/tigerowo/infinite-canvas/model"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

func ListUserCanvasProjects(userID string) ([]model.CanvasProject, error) {
	db, err := DB()
	if err != nil {
		return nil, err
	}

	var projects []model.CanvasProject
	err = db.Where(
		"user_id = ? AND deleted_at = ''",
		strings.TrimSpace(userID),
	).Order("updated_at DESC").Find(&projects).Error
	return projects, err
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
		err = db.Model(project).Select("project_data", "updated_at").UpdateColumns(project).Error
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
) ([]model.CanvasProject, error) {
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
	records := make([]model.CanvasProject, 0, len(ids))
	for _, id := range ids {
		records = append(records, model.CanvasProject{
			UserID:    strings.TrimSpace(userID),
			ID:        id,
			CreatedAt: deletedAt,
			UpdatedAt: deletedAt,
			DeletedAt: deletedAt,
		})
	}

	return mediaTx(userID, func(tx *gorm.DB, refs map[string]string) error {
		for _, p := range records { refs["canvas:"+p.UserID+":"+p.ID] = "" }
		if media.Session != "" { refs["undo:"+userID+":"+media.Session] = "" }
		return tx.Clauses(clause.OnConflict{
		Columns: []clause.Column{
			{Name: "user_id"},
			{Name: "id"},
		},
		DoUpdates: clause.AssignmentColumns([]string{
			"project_data",
			"updated_at",
			"deleted_at",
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
