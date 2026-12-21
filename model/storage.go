package model

// StorageObject 存储对象（S3/R2、WebDAV 共用文件索引）。
type StorageObject struct {
	ID         string `json:"id" gorm:"primaryKey;index:idx_storage_due,priority:2"`
	ProviderID string `json:"providerId" gorm:"index"`
	Bucket     string `json:"bucket" gorm:"size:191"`
	ObjectKey  string `json:"objectKey" gorm:"size:1024"`
	PublicURL  string `json:"publicUrl"`
	MimeType   string `json:"mimeType" gorm:"size:191"`
	Bytes      int64  `json:"bytes"`
	Width      int    `json:"width"`
	Height     int    `json:"height"`
	SHA256     string `json:"sha256" gorm:"size:64"`
	Direct     bool   `json:"direct"`
	CreatedBy  string `json:"createdBy" gorm:"index"`
	CreatedAt  string `json:"createdAt" gorm:"size:64"`
	DeletedAt  string `json:"deletedAt" gorm:"size:64"`
	StorageTarget string `json:"-" gorm:"size:32"`
	GCAt       *int64 `json:"-" gorm:"index:idx_storage_due,priority:1"`
	Attempts int `json:"-" gorm:"not null;default:0"`
	ManagedDelete bool `json:"managedDelete,omitempty" gorm:"-"`
}

type CanvasMedia struct {
	Studio bool `json:"-"`
	Elements *struct {
		Client string   `json:"client"`
		Held   []string `json:"held"`
	} `json:"elements,omitempty"`
	Session string   `json:"session"`
	Held    []string `json:"held"`
	Removed []string `json:"removed"`
	Keep    []string `json:"keep"`
	Ack     bool     `json:"ack"`
	Watch   bool     `json:"-"`
}

type StorageObjectRef struct {
	ObjectID string `gorm:"size:36;primaryKey"`
	Source   string `gorm:"size:255;primaryKey;index"`
}
