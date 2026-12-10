package model

// Prompt 提示词记录。
type Prompt struct {
	ID        string   `json:"id" gorm:"primaryKey"`
	Title     string   `json:"title" gorm:"size:191"`
	CoverURL  string   `json:"coverUrl"`
	Prompt    string   `json:"prompt"`
	Tags      []string `json:"tags" gorm:"serializer:json"`
	Category  string   `json:"category" gorm:"index"`
	GithubURL string   `json:"githubUrl" gorm:"-"`
	Preview   string   `json:"preview"`
	CreatedAt string   `json:"createdAt" gorm:"size:64"`
	UpdatedAt string   `json:"updatedAt" gorm:"size:64"`
}

// PromptList 提示词分页结果。
type PromptList struct {
	Items      []Prompt `json:"items"`
	Tags       []string `json:"tags"`
	Categories []string `json:"categories"`
	Total      int      `json:"total"`
}

// PromptCategory 提示词分类。
type PromptCategory struct {
	Category    string            `json:"category" gorm:"primaryKey"`
	Name        string            `json:"name"`
	Description string            `json:"description"`
	GithubURL   string            `json:"githubUrl"`
	SourceURL   string            `json:"sourceUrl,omitempty"`
	FieldMap    map[string]string `json:"fieldMap,omitempty"`
	Remote      bool              `json:"remote"`
	BuiltIn     bool              `json:"builtIn"`
	Enabled     bool              `json:"enabled"`
	UpdatedAt   string            `json:"updatedAt"`
}

// PromptSourcesConfig settings 表中 prompt-sources 的存储结构。
type PromptSourcesConfig struct {
	DisabledBuiltIn []string         `json:"disabledBuiltIn"`
	CustomSources   []PromptCategory `json:"customSources"`
}
