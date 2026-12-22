package service

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/robfig/cron/v3"
	"github.com/tigerowo/infinite-canvas/model"
	"github.com/tigerowo/infinite-canvas/repository"
	"gorm.io/gorm"
)

// UploadedStorageObject 上传存储对象返回结果。
type UploadedStorageObject struct {
	Studio string `json:"studio,omitempty"`
	ID         string `json:"id"`
	URL        string `json:"url"`
	StorageKey string `json:"storageKey"`
	Bytes      int64  `json:"bytes"`
	MimeType   string `json:"mimeType"`
}

type DirectStorageObjectInput struct {
	Studio     string                     `json:"studio"`
	Provider  StorageObjectProviderInput `json:"provider"`
	ObjectKey string                     `json:"objectKey"`
	MimeType  string                     `json:"mimeType"`
	Bytes     int64                      `json:"bytes"`
}

// DownloadedStorageObject 下载存储对象结果。
type DownloadedStorageObject struct {
	Object        model.StorageObject
	Stream        io.ReadCloser
	StatusCode    int
	ContentLength int64
	ContentRange  string
	AcceptRanges  bool
}

type storageObjectStream struct {
	Body          io.ReadCloser
	StatusCode    int
	ContentLength int64
	ContentRange  string
	AcceptRanges  bool
}

// StorageCapacityResult 存储容量统计结果。
type StorageCapacityResult struct {
	Bytes        int64  `json:"bytes"`
	LimitBytes   int64  `json:"limitBytes"`
	OverLimit    bool   `json:"overLimit"`
	CheckedAt    string `json:"checkedAt"`
	ProviderName string `json:"providerName"`
}

const defaultStorageCapacityLimitBytes int64 = 9 * 1024 * 1024 * 1024

var (
	storageCapacityCron *cron.Cron
	storageCapacityOnce sync.Once
	storageCapacityMu   sync.Mutex
)

// HasAdminStorageProvider 检查管理员是否配置了有效的对象存储。
func HasAdminStorageProvider(storage model.PrivateStorageSetting) bool {
	for _, provider := range storage.Providers {
		if provider.Enabled && storageProviderConfigured(provider) {
			return true
		}
	}
	return false
}

func canUseGlobalStorage(ctx context.Context, storage model.PrivateStorageSetting) bool {
	user, ok := UserFromContext(ctx)
	if !ok || user.ID == "" || user.Role == model.UserRoleGuest {
		return false
	}
	return user.Role == model.UserRoleAdmin || storage.AllowUserGlobalProvider
}

// HasActiveCloudStorage 判断当前请求是否有可用的云存储。
func HasActiveCloudStorage(ctx context.Context) (bool, error) {
	settings, err := repository.GetSettings()
	if err != nil {
		return false, err
	}
	settings = normalizeSettings(settings)
	storage := normalizePrivateStorageSetting(settings.Private.Storage)
	if canUseGlobalStorage(ctx, storage) && HasAdminStorageProvider(storage) {
		return true, nil
	}
	if storage.AllowUserProvider {
		user, ok := UserFromContext(ctx)
		if ok && user.ID != "" {
			for _, provider := range userStorageProvidersForOwner(user.ID) {
				if provider.Enabled && storageProviderConfigured(provider) { return true, nil }
			}
		}
	}
	return false, nil
}

// PublicStorageConfig 返回公开存储配置。
func PublicStorageConfig() (model.PublicStorageConfig, error) {
	settings, err := repository.GetSettings()
	if err != nil {
		return model.PublicStorageConfig{}, err
	}
	settings = normalizeSettings(settings)
	storage := normalizePrivateStorageSetting(settings.Private.Storage)

	mode := "local_indexeddb"
	if HasAdminStorageProvider(storage) {
		mode = "server_sqlite_s3"
	} else if storage.AllowUserProvider {
		mode = "hybrid"
	}

	return model.PublicStorageConfig{PublicStorageSetting: model.PublicStorageSetting{Mode: mode, AllowUserProvider: storage.AllowUserProvider, AllowUserGlobalProvider: storage.AllowUserGlobalProvider}, AutoSyncAllAssets: storage.AutoSyncAllAssets}, nil
}

// StorageObjectInfo 获取存储对象元数据。
func StorageObjectInfo(id string) (model.StorageObject, error) {
	object, err := repository.GetStorageObject(id)
	object.ManagedDelete = object.GCAt != nil
	return object, err
}

// SaveCurrentUserStorageProvider 保存用户配置的存储提供商。
func SaveCurrentUserStorageProvider(ctx context.Context, incoming UserStorageProviders) (UserConfigPayload, error) {
	user, ok := UserFromContext(ctx)
	if !ok || user.ID == "" {
		return UserConfigPayload{}, errors.New("请先登录")
	}
	config, _, err := repository.GetUserConfig(user.ID)
	if err != nil {
		return UserConfigPayload{}, err
	}
	providers := readUserStorageProviders(config.StorageProvider)
	if incoming.S3 != nil {
		provider := *incoming.S3
		provider.Type = model.StorageProviderTypeS3
		providers.S3 = &provider
	}
	if incoming.WebDAV != nil {
		provider := *incoming.WebDAV
		provider.Type = model.StorageProviderTypeWebDAV
		providers.WebDAV = &provider
	}
	if err := validateUserStorageProviderTypes(providers); err != nil {
		return UserConfigPayload{}, err
	}
	raw, err := json.Marshal(providers)
	if err != nil {
		return UserConfigPayload{}, err
	}
	current := now()
	if config.UserID == "" {
		config.UserID = user.ID
		config.CreatedAt = current
	}
	config.StorageProvider = string(raw)
	config.UpdatedAt = current
	if _, err := repository.SaveUserConfig(config); err != nil {
		return UserConfigPayload{}, err
	}
	return CurrentUserConfig(ctx)
}

// UploadStorageObject 上传对象到存储。
func UploadStorageObject(ctx context.Context, filename string, contentType string, data []byte) (UploadedStorageObject, error) {
	return UploadStorageObjectWithProvider(ctx, filename, contentType, data, nil, "")
}

// UploadTemporaryFile 原样转发上传请求并返回临时下载地址。
func UploadTemporaryFile(ctx context.Context, body io.Reader, contentType string, contentLength int64) (string, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://tmpfile.link/api/upload", body)
	if err != nil {
		return "", err
	}
	request.Header.Set("Content-Type", contentType)
	request.ContentLength = contentLength

	response, err := SafeProxyHTTPClient().Do(request)
	if err != nil {
		return "", safeMessageError{message: "匿名上传服务不可达"}
	}
	defer response.Body.Close()
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		return "", safeMessageError{message: "匿名上传失败"}
	}

	var result struct {
		URL string `json:"downloadLinkEncoded"`
	}
	if err := json.NewDecoder(response.Body).Decode(&result); err != nil {
		return "", safeMessageError{message: "匿名上传结果无效"}
	}
	result.URL = strings.TrimSpace(result.URL)
	if result.URL == "" {
		return "", safeMessageError{message: "匿名上传未返回链接"}
	}
	return result.URL, nil
}

// UploadStorageObjectWithProvider 上传对象到存储（可选用户自定义 Provider）。
func UploadStorageObjectWithProvider(ctx context.Context, filename string, contentType string, data []byte, providerInput *StorageObjectProviderInput, studio string) (UploadedStorageObject, error) {
	settings, err := repository.GetSettings()
	if err != nil {
		return UploadedStorageObject{}, err
	}
	storage := normalizePrivateStorageSetting(settings.Private.Storage)
	usingUserProvider := providerInput != nil && storage.AllowUserProvider
	var provider model.StorageProvider
	if usingUserProvider {
		provider = normalizeUserStorageProvider(*providerInput, ctx)
		if !provider.Enabled || !storageProviderConfigured(provider) {
			return UploadedStorageObject{}, errors.New("用户对象存储配置不完整")
		}
	} else {
		if !canUseGlobalStorage(ctx, storage) {
			return UploadedStorageObject{}, errors.New("服务端对象存储未启用")
		}
		provider, err = selectStorageProvider(storage)
		if err != nil {
			return UploadedStorageObject{}, errors.New("服务端对象存储未启用")
		}
	}
	objectID := uuid.NewString()
	ext := path.Ext(filename)
	if ext == "" {
		ext = extensionForContentType(contentType)
	}
	if provider.Type == model.StorageProviderTypeWebDAV && ext == ".bin" && strings.HasPrefix(strings.ToLower(contentType), "video/mp4") {
		ext = ".mp4"
	}
	userID := "anonymous"
	if user, ok := UserFromContext(ctx); ok && user.ID != "" {
		userID = user.ID
	}
	nowTime := time.Now()
	objectKey := strings.Trim(strings.Trim(provider.PathPrefix, "/")+"/"+userID+"/"+nowTime.Format("2006/01/02")+"/"+objectID+ext, "/")
	sum := sha256.Sum256(data)
	payloadHash := hex.EncodeToString(sum[:])
	if err := putStorageObject(provider, objectKey, contentType, data, payloadHash); err != nil {
		return UploadedStorageObject{}, err
	}
	publicURL := objectURL(provider, objectKey)
	object := model.StorageObject{
		ID: objectID, ProviderID: provider.ID, Bucket: provider.Bucket, ObjectKey: objectKey, PublicURL: publicURL,
		MimeType: contentType, Bytes: int64(len(data)), SHA256: payloadHash, CreatedBy: userID, CreatedAt: now(),
		StorageTarget: storageTarget(provider),
	}
	return saveUpload(ctx, object, usingUserProvider, studio)
}

// RegisterDirectStorageObject 登记浏览器已直传至用户 WebDAV 的对象。
func RegisterDirectStorageObject(ctx context.Context, input DirectStorageObjectInput) (UploadedStorageObject, error) {
	user, ok := UserFromContext(ctx)
	if !ok || user.ID == "" || user.Role == model.UserRoleGuest {
		return UploadedStorageObject{}, errors.New("请先登录")
	}
	settings, err := repository.GetSettings()
	if err != nil {
		return UploadedStorageObject{}, err
	}
	storage := normalizePrivateStorageSetting(settings.Private.Storage)
	if !storage.AllowUserProvider || input.Provider.Type != model.StorageProviderTypeWebDAV {
		return UploadedStorageObject{}, errors.New("用户 WebDAV 未启用")
	}
	provider := normalizeUserStorageProvider(input.Provider, ctx)
	if !provider.Enabled || !storageProviderConfigured(provider) {
		return UploadedStorageObject{}, errors.New("用户 WebDAV 配置不完整")
	}
	objectKey, err := cleanStoragePath(input.ObjectKey)
	if err != nil {
		return UploadedStorageObject{}, err
	}
	prefix := strings.Trim(path.Join(provider.PathPrefix, user.ID), "/") + "/"
	if !strings.HasPrefix(objectKey, prefix) {
		return UploadedStorageObject{}, errors.New("WebDAV 对象路径无效")
	}
	contentType := strings.TrimSpace(input.MimeType)
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	if input.Bytes < 0 {
		return UploadedStorageObject{}, errors.New("文件大小无效")
	}
	objectID := uuid.NewString()
	object := model.StorageObject{
		ID: objectID, ProviderID: provider.ID, ObjectKey: objectKey, MimeType: contentType,
		Bytes: input.Bytes, Direct: true, CreatedBy: user.ID, CreatedAt: now(),
		StorageTarget: storageTarget(provider),
	}
	return saveUpload(ctx, object, true, input.Studio)
}

func saveUpload(ctx context.Context, object model.StorageObject, personal bool, studio string) (UploadedStorageObject, error) {
	object.GCAt = storageGCAt(ctx, object, personal)
	source := ""
	if object.GCAt != nil && strings.HasPrefix(studio, "studio-") && len(studio) <= 64 {
		source = "undo:"+object.CreatedBy+":"+studio
	}
	if _, err := repository.SaveStorageObject(object, source); err != nil { return UploadedStorageObject{}, err }
	url := object.PublicURL
	if url == "" { url = "/api/files/"+object.ID+"/content" }
	if object.Direct { url += "?direct=1" }
	result := UploadedStorageObject{ID: object.ID, URL: url, StorageKey: "server:"+object.ID, Bytes: object.Bytes, MimeType: object.MimeType}
	if source != "" {
		expireHistory(source, nil)
		result.Studio = studio
	}
	return result, nil
}

func SaveStudioInputs(ctx context.Context, media *model.CanvasMedia) error {
	u, ok := UserFromContext(ctx)
	if !ok || u.ID == "" || !strings.HasPrefix(media.Session, "studio-") || len(media.Session)>64 {
		return errors.New("创作台会话无效")
	}
	source := "undo:"+u.ID+":"+media.Session
	if e := media.Elements; e != nil && (e.Client == "" || len(e.Client)>64 || len(e.Held)>12) { return errors.New("元素引用无效") }
	if media.Held == nil && media.Elements == nil { return repository.UpdateStorageHistory(source) }
	media.Studio, media.Keep = true, nil
	if err := repository.UpdateStorageHistory(source, media); err != nil { return err }
	if media.Watch { expireHistory(source, nil) }
	return nil
}

func storageTarget(p model.StorageProvider) string {
	id := p.ID
	if p.OwnerUserID != "" { id = "" }
	return providerSecureHash([]string{p.OwnerUserID, id, p.Type, p.Endpoint, p.Bucket, strconv.FormatBool(p.BucketInHost), p.Username})
}

func storageGCAt(ctx context.Context, object model.StorageObject, personal bool) *int64 {
	u, ok := UserFromContext(ctx)
	if !ok || u.ID == "" || u.Role == model.UserRoleGuest { return nil }
	idle := int64(-1)
	if !personal { return &idle }
	if _, ok := findStorageProviderForObject(object, userStorageProvidersForOwner(u.ID)); !ok { return nil }
	return &idle
}

// DeleteStorageObject 删除存储对象。
func DeleteStorageObject(ctx context.Context, id string, providerInput *StorageObjectProviderInput) error {
	object, err := repository.GetStorageObject(id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil
		}
		return err
	}
	user, ok := UserFromContext(ctx)
	if ok && object.CreatedBy != "" && object.CreatedBy != user.ID {
		return errors.New("无权删除该对象")
	}
	if object.GCAt != nil {
		if !ok || user.ID != object.CreatedBy { return errors.New("无权删除该对象") }
		if err := repository.QueueStorageDelete(id, user.ID); err != nil { return err }
		if providerInput == nil { return nil }
		if _, err := resolveStorageProvider(ctx, object, nil); err == nil { return nil }
		p, err := resolveStorageProvider(ctx, object, providerInput)
		if err != nil { return err }
		db, err := repository.DB()
		if err != nil { return err }
		objects, _, err := repository.ClaimStorageDeletes(db, time.Now(), id, 1, nil)
		if err != nil { return err }
		if len(objects) == 0 {
			current, e := repository.GetStorageObject(id)
			if errors.Is(e,gorm.ErrRecordNotFound) { return nil }
			if e != nil { return e }
			if current.DeletedAt != "" { return errors.New("删除任务正在处理") }
			return nil
		}
		return finishDelete(db, objects[0], deleteStorageObjectData(p, objects[0].ObjectKey))
	}
	provider, err := resolveStorageProvider(ctx, object, providerInput)
	if err != nil { return err }
	if err := deleteStorageObjectData(provider, object.ObjectKey); err != nil { return err }
	return repository.DeleteStorageObjectRecord(id)
}

func resolveStorageProvider(ctx context.Context, object model.StorageObject, providerInput *StorageObjectProviderInput) (model.StorageProvider, error) {
	providers := userStorageProvidersForOwner(object.CreatedBy)
	if providerInput == nil {
		if p, ok := findStorageProviderForObject(object, providers); ok { return p, nil }
		providers = nil
	}
	settings, err := repository.GetSettings()
	if err != nil { return model.StorageProvider{}, err }
	storage := normalizePrivateStorageSetting(settings.Private.Storage)
	if providerInput != nil && storage.AllowUserProvider {
		providers = append([]model.StorageProvider{normalizeUserStorageProvider(*providerInput, ctx)}, providers...)
	}
	if p, ok := findStorageProviderForObject(object, append(providers, storage.Providers...)); ok { return p, nil }
	return model.StorageProvider{}, errors.New("对象存储配置不存在")
}

func RunStorageDeletes() {
	db, err := repository.DB()
	if err != nil { log.Print(err); return }
	for {
		keys, err := repository.RecoverStorageDeletes(db)
		if err != nil { log.Print(err); time.Sleep(5*time.Second); continue }
		for _, key := range keys { expireHistory(key, nil) }
		break
	}
	finished := make(chan model.StorageObject, 4)
	var batch, done []model.StorageObject
	providers := make(map[string]model.StorageProvider)
	active := 0
	for {
		for active == cap(finished) || len(finished) > 0 {
			if o := <-finished; o.ID != "" { done = append(done, o) }
			active--
		}
		if len(batch) == 0 {
			var wait time.Duration
			batch, wait, err = repository.ClaimStorageDeletes(db, time.Now(), "", 2*cap(finished)-active, done)
			if err != nil { batch = nil; log.Print(err); time.Sleep(5*time.Second); continue }
			done = done[:0]
			clear(providers)
			if len(batch) == 0 {
				var timer <-chan time.Time
				if wait >= 0 { timer = time.After(wait) }
				select { case <-repository.StorageWake: case <-timer: }
				continue
			}
		}
		o := batch[0]
		batch = batch[1:]
		active++
		p, ok := providers[o.StorageTarget]
		var err error
		if !ok {
			p, err = resolveStorageProvider(context.Background(), o, nil)
			if err == nil && o.StorageTarget != "" { providers[o.StorageTarget] = p }
		}
		run := func() {
			if err == nil { err = deleteStorageObjectData(p, o.ObjectKey) }
			if err != nil { finishDelete(db, o, err); o.ID = "" }
			finished <- o
			repository.WakeStorage()
		}
		if p.Type == model.StorageProviderTypeS3 { go run() } else { run() }
	}
}

func finishDelete(db *gorm.DB, o model.StorageObject, err error) error {
	var retry int64
	if err != nil && o.Attempts < 4 {
		delay := [...]time.Duration{5*time.Second, time.Minute, 5*time.Minute}[min(o.Attempts, 2)]
		retry = time.Now().Add(delay).UnixMilli()
		log.Printf("storage delete %s retry in %s: %v", o.ID, delay, err)
	}
	for {
		if e := repository.FinishStorageDelete(db, retry, o); e == nil { break } else { log.Print(e) }
		time.Sleep(5*time.Second)
	}
	if retry != 0 { repository.WakeStorage() }
	return err
}

// DeleteDirectStorageObjectRecord 托管文件交给后台，浏览器已自行删除的文件仅移除索引。
func DeleteDirectStorageObjectRecord(ctx context.Context, id string) error {
	object, err := repository.GetStorageObject(id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	user, ok := UserFromContext(ctx)
	if !ok || user.ID == "" || object.CreatedBy != user.ID || !object.Direct {
		return errors.New("无权删除该对象记录")
	}
	if object.GCAt != nil { return repository.QueueStorageDelete(id, user.ID) }
	return repository.DeleteStorageObjectRecord(id)
}

// MeasureUserStorageProvider 统计用户存储提供商的已用容量。
func MeasureUserStorageProvider(ctx context.Context, providerInput StorageObjectProviderInput) (StorageCapacityResult, error) {
	provider := normalizeUserStorageProvider(providerInput, ctx)
	bytes, err := measureStorageProvider(provider)
	if err != nil {
		return StorageCapacityResult{}, err
	}
	checkedAt := now()
	return StorageCapacityResult{Bytes: bytes, LimitBytes: defaultStorageCapacityLimitBytes, OverLimit: bytes >= defaultStorageCapacityLimitBytes, CheckedAt: checkedAt, ProviderName: provider.Name}, nil
}

// MeasureAdminStorageProvider 管理员统计存储容量。
func MeasureAdminStorageProvider(index int, providerInput *model.StorageProvider) (StorageCapacityResult, error) {
	settings, err := repository.GetSettings()
	if err != nil {
		return StorageCapacityResult{}, err
	}
	settings = normalizeSettings(settings)
	storage := settings.Private.Storage
	targetIndex := -1
	if providerInput != nil {
		inputID := strings.TrimSpace(providerInput.ID)
		for i, item := range storage.Providers {
			if inputID != "" && item.ID == inputID {
				targetIndex = i
				break
			}
		}
	} else if index >= 0 && index < len(storage.Providers) {
		targetIndex = index
	}
	if targetIndex < 0 {
		return StorageCapacityResult{}, errors.New("对象存储配置不存在，请先保存设置")
	}
	savedProvider := storage.Providers[targetIndex]
	provider := savedProvider
	if providerInput != nil {
		provider = normalizeStorageProvider(*providerInput)
		provider.ID = savedProvider.ID
		inheritSavedStorageSecrets(&provider, savedProvider)
	}
	bytes, err := measureStorageProvider(provider)
	if err != nil {
		return StorageCapacityResult{}, err
	}
	checkedAt := now()
	limit := storage.CapacityLimitBytes
	if limit <= 0 {
		limit = defaultStorageCapacityLimitBytes
	}
	provider.CapacityBytes = bytes
	provider.CapacityCheckedAt = checkedAt
	provider.CapacityExceeded = bytes >= limit
	if provider.CapacityExceeded {
		provider.Enabled = false
	}
	storage.Providers[targetIndex] = provider
	settings.Private.Storage = storage
	if _, err := repository.SaveSettings(settings, now()); err != nil {
		return StorageCapacityResult{}, err
	}
	return StorageCapacityResult{Bytes: bytes, LimitBytes: limit, OverLimit: provider.CapacityExceeded, CheckedAt: checkedAt, ProviderName: provider.Name}, nil
}

// MeasureAllEnabledStorageProviders 统计所有启用的存储提供商的容量。
func MeasureAllEnabledStorageProviders() {
	settings, err := repository.GetSettings()
	if err != nil {
		log.Printf("storage capacity settings load failed err=%v", err)
		return
	}
	settings = normalizeSettings(settings)
	storage := settings.Private.Storage
	changed := false
	for i, provider := range storage.Providers {
		if !provider.Enabled {
			continue
		}
		bytes, err := measureStorageProvider(provider)
		if err != nil {
			log.Printf("storage capacity measure failed provider=%s err=%v", provider.Name, err)
			continue
		}
		provider.CapacityBytes = bytes
		provider.CapacityCheckedAt = now()
		provider.CapacityExceeded = bytes >= storage.CapacityLimitBytes
		if provider.CapacityExceeded {
			provider.Enabled = false
		}
		storage.Providers[i] = provider
		changed = true
	}
	if changed {
		settings.Private.Storage = storage
		if _, err := repository.SaveSettings(settings, now()); err != nil {
			log.Printf("storage capacity settings save failed err=%v", err)
		}
	}
}

// StartStorageCapacityScheduler 启动存储容量定时统计。
func StartStorageCapacityScheduler() {
	storageCapacityOnce.Do(func() {
		storageCapacityCron = cron.New()
		storageCapacityCron.Start()
	})
	RefreshStorageCapacityScheduler()
}

// RefreshStorageCapacityScheduler 刷新存储容量定时统计计划。
func RefreshStorageCapacityScheduler() {
	storageCapacityMu.Lock()
	defer storageCapacityMu.Unlock()
	if storageCapacityCron == nil {
		return
	}
	for _, entry := range storageCapacityCron.Entries() {
		storageCapacityCron.Remove(entry.ID)
	}
	settings, err := repository.GetSettings()
	if err != nil {
		log.Printf("load storage capacity setting failed err=%v", err)
		return
	}
	setting := normalizePrivateStorageSetting(settings.Private.Storage).CapacityCheck
	if setting.Enabled == nil || !*setting.Enabled {
		return
	}
	if _, err := storageCapacityCron.AddFunc(setting.Cron, MeasureAllEnabledStorageProviders); err != nil {
		log.Printf("add storage capacity cron failed cron=%s err=%v", setting.Cron, err)
	}
}

// DownloadStorageObject 下载存储对象内容。
func DownloadStorageObject(id string, rangeHeader string) (DownloadedStorageObject, error) {
	object, err := repository.GetStorageObject(id)
	if err != nil {
		return DownloadedStorageObject{}, err
	}

	if provider, loadErr := resolveStorageProvider(context.Background(), object, nil); loadErr == nil {
		var stream storageObjectStream
		var readErr error
		switch provider.Type {
		case model.StorageProviderTypeS3:
			stream, readErr = getS3ObjectStream(provider, object.ObjectKey, rangeHeader)
		case model.StorageProviderTypeWebDAV:
			stream, readErr = getWebDAVObjectStream(provider, object.ObjectKey, object.Bytes, rangeHeader)
		}
		if readErr == nil && stream.Body != nil {
			return downloadedStorageObject(object, stream), nil
		}
	}

	if object.PublicURL != "" {
		request, err := http.NewRequest(http.MethodGet, object.PublicURL, nil)
		if err != nil {
			return DownloadedStorageObject{}, err
		}
		if strings.TrimSpace(rangeHeader) != "" {
			request.Header.Set("Range", rangeHeader)
		}
		response, err := SafeProxyHTTPClient().Do(request)
		if err != nil {
			return DownloadedStorageObject{}, err
		}
		if !storageDownloadStatus(response.StatusCode) {
			body, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
			_ = response.Body.Close()
			return DownloadedStorageObject{}, fmt.Errorf("对象存储读取失败: %s %s", response.Status, string(body))
		}
		return downloadedStorageObject(object, httpStorageObjectStream(response, response.Header.Get("Accept-Ranges") != "")), nil
	}

	return DownloadedStorageObject{}, errors.New("无法读取对象存储文件")
}

func downloadedStorageObject(object model.StorageObject, stream storageObjectStream) DownloadedStorageObject {
	return DownloadedStorageObject{
		Object: object, Stream: stream.Body, StatusCode: stream.StatusCode,
		ContentLength: stream.ContentLength, ContentRange: stream.ContentRange, AcceptRanges: stream.AcceptRanges,
	}
}

func httpStorageObjectStream(response *http.Response, acceptRanges bool) storageObjectStream {
	return storageObjectStream{
		Body: response.Body, StatusCode: response.StatusCode, ContentLength: response.ContentLength,
		ContentRange: response.Header.Get("Content-Range"), AcceptRanges: acceptRanges,
	}
}

func storageDownloadStatus(status int) bool {
	return status >= 200 && status < 300 || status == http.StatusRequestedRangeNotSatisfiable
}

type storageByteRange struct {
	offset int64
	length int64
}

func parseStorageByteRange(value string, size int64) (storageByteRange, bool) {
	value = strings.TrimSpace(value)
	if size <= 0 || !strings.HasPrefix(strings.ToLower(value), "bytes=") {
		return storageByteRange{}, false
	}
	value = strings.TrimSpace(value[len("bytes="):])
	if value == "" || strings.Contains(value, ",") {
		return storageByteRange{}, false
	}
	parts := strings.SplitN(value, "-", 2)
	if len(parts) != 2 {
		return storageByteRange{}, false
	}
	if parts[0] == "" {
		suffix, err := strconv.ParseInt(parts[1], 10, 64)
		if err != nil || suffix <= 0 {
			return storageByteRange{}, false
		}
		if suffix > size {
			suffix = size
		}
		return storageByteRange{offset: size - suffix, length: suffix}, true
	}
	start, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil || start < 0 || start >= size {
		return storageByteRange{}, false
	}
	end := size - 1
	if parts[1] != "" {
		end, err = strconv.ParseInt(parts[1], 10, 64)
		if err != nil || end < start {
			return storageByteRange{}, false
		}
		if end >= size {
			end = size - 1
		}
	}
	return storageByteRange{offset: start, length: end - start + 1}, true
}

// selectStorageProvider 按权重选择一个启用的存储提供商。
func selectStorageProvider(storage model.PrivateStorageSetting) (model.StorageProvider, error) {
	var candidates []model.StorageProvider
	for _, provider := range storage.Providers {
		if provider.Enabled && storageProviderConfigured(provider) {
			for i := 0; i < provider.Weight; i++ {
				candidates = append(candidates, provider)
			}
		}
	}
	if len(candidates) == 0 {
		return model.StorageProvider{}, errors.New("没有可用对象存储配置")
	}
	return candidates[int(time.Now().UnixNano())%len(candidates)], nil
}

func storageProviderConfigured(provider model.StorageProvider) bool {
	if provider.Endpoint == "" {
		return false
	}
	switch provider.Type {
	case model.StorageProviderTypeS3:
		return provider.Bucket != "" && provider.AccessKeyID != "" && provider.SecretAccessKey != ""
	case model.StorageProviderTypeWebDAV:
		return provider.Username != "" && provider.Password != ""
	default:
		return false
	}
}

func putStorageObject(provider model.StorageProvider, objectKey string, contentType string, data []byte, payloadHash string) error {
	switch provider.Type {
	case model.StorageProviderTypeS3:
		return putS3Object(provider, objectKey, contentType, data, payloadHash)
	case model.StorageProviderTypeWebDAV:
		return putWebDAVObject(provider, objectKey, data)
	default:
		return errors.New("存储类型不支持")
	}
}

func deleteStorageObjectData(provider model.StorageProvider, objectKey string) error {
	switch provider.Type {
	case model.StorageProviderTypeS3:
		return deleteS3Object(provider, objectKey)
	case model.StorageProviderTypeWebDAV:
		return deleteWebDAVObject(provider, objectKey)
	default:
		return errors.New("存储类型不支持")
	}
}

func measureStorageProvider(provider model.StorageProvider) (int64, error) {
	switch provider.Type {
	case model.StorageProviderTypeS3:
		return measureS3Provider(provider)
	case model.StorageProviderTypeWebDAV:
		return measureWebDAVProvider(provider)
	default:
		return 0, errors.New("存储类型不支持")
	}
}

// putS3Object 上传对象到 S3 兼容存储。
func putS3Object(provider model.StorageProvider, objectKey string, contentType string, data []byte, payloadHash string) error {
	request, err := newS3Request(http.MethodPut, provider, objectKey, bytes.NewReader(data), int64(len(data)), payloadHash)
	if err != nil {
		return err
	}
	request.Header.Set("Content-Type", contentType)
	response, err := SafeProxyHTTPClient().Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
		return fmt.Errorf("对象存储上传失败: %s %s", response.Status, string(body))
	}
	return nil
}

// getS3ObjectStream 从 S3 兼容存储流式读取对象。
func getS3ObjectStream(provider model.StorageProvider, objectKey string, rangeHeader string) (storageObjectStream, error) {
	request, err := newS3Request(http.MethodGet, provider, objectKey, nil, 0)
	if err != nil {
		return storageObjectStream{}, err
	}
	if strings.TrimSpace(rangeHeader) != "" {
		request.Header.Set("Range", rangeHeader)
	}
	response, err := SafeProxyHTTPClient().Do(request)
	if err != nil {
		return storageObjectStream{}, err
	}
	if !storageDownloadStatus(response.StatusCode) {
		_ = response.Body.Close()
		return storageObjectStream{}, fmt.Errorf("对象读取失败: %s", response.Status)
	}
	return httpStorageObjectStream(response, true), nil
}

// deleteS3Object 从 S3 兼容存储删除对象。
func deleteS3Object(provider model.StorageProvider, objectKey string) error {
	request, err := newS3Request(http.MethodDelete, provider, objectKey, nil, 0)
	if err != nil {
		return err
	}
	response, err := SafeProxyHTTPClient().Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
		return fmt.Errorf("对象存储删除失败: %s %s", response.Status, string(body))
	}
	return nil
}

// measureS3Provider 统计 S3 存储桶的总容量。
func measureS3Provider(provider model.StorageProvider) (int64, error) {
	if provider.Endpoint == "" || provider.Bucket == "" || provider.AccessKeyID == "" || provider.SecretAccessKey == "" {
		return 0, errors.New("对象存储配置不完整")
	}
	var total int64
	var token string
	for {
		query := url.Values{}
		query.Set("list-type", "2")
		if token != "" {
			query.Set("continuation-token", token)
		}
		request, err := newS3RequestWithQuery(http.MethodGet, provider, "", query, nil, 0)
		if err != nil {
			return 0, err
		}
		response, err := SafeProxyHTTPClient().Do(request)
		if err != nil {
			return 0, err
		}
		body, readErr := io.ReadAll(io.LimitReader(response.Body, 32*1024*1024))
		_ = response.Body.Close()
		if readErr != nil {
			return 0, readErr
		}
		if response.StatusCode < 200 || response.StatusCode >= 300 {
			return 0, fmt.Errorf("对象存储容量统计失败: %s %s", response.Status, string(body))
		}
		var result listBucketResult
		if err := xml.Unmarshal(body, &result); err != nil {
			return 0, err
		}
		for _, item := range result.Contents {
			total += item.Size
		}
		if !result.IsTruncated || strings.TrimSpace(result.NextContinuationToken) == "" {
			return total, nil
		}
		token = result.NextContinuationToken
	}
}

func newS3Request(method string, provider model.StorageProvider, objectKey string, body io.Reader, contentLength int64, payloadHashes ...string) (*http.Request, error) {
	return newS3RequestWithQuery(method, provider, objectKey, nil, body, contentLength, payloadHashes...)
}

func newS3RequestWithQuery(method string, provider model.StorageProvider, objectKey string, query url.Values, body io.Reader, contentLength int64, payloadHashes ...string) (*http.Request, error) {
	endpoint, err := url.Parse(strings.TrimRight(provider.Endpoint, "/"))
	if err != nil {
		return nil, err
	}
	escapedKey := strings.TrimLeft(objectKey, "/")
	basePath := strings.TrimRight(endpoint.Path, "/")
	if provider.BucketInHost {
		endpoint.Host = provider.Bucket + "." + endpoint.Host
		endpoint.Path = basePath + "/" + escapedKey
	} else {
		endpoint.Path = basePath + "/" + provider.Bucket + "/" + escapedKey
	}
	endpoint.RawPath = strings.ReplaceAll(strings.ReplaceAll(url.QueryEscape(endpoint.Path), "+", "%20"), "%2F", "/")
	if query != nil {
		endpoint.RawQuery = strings.ReplaceAll(query.Encode(), "+", "%20")
	}
	request, err := http.NewRequest(method, endpoint.String(), body)
	if err != nil {
		return nil, err
	}
	if contentLength > 0 {
		request.ContentLength = contentLength
	}
	payloadHash := "UNSIGNED-PAYLOAD"
	if len(payloadHashes) > 0 {
		payloadHash = payloadHashes[0]
	}
	signS3Request(request, provider, payloadHash)
	return request, nil
}

func signS3Request(request *http.Request, provider model.StorageProvider, payloadHash string) {
	nowTime := time.Now().UTC()
	amzDate := nowTime.Format("20060102T150405Z")
	dateStamp := nowTime.Format("20060102")
	region := provider.Region
	if region == "" {
		region = "auto"
	}
	request.Header.Set("Host", request.URL.Host)
	request.Header.Set("X-Amz-Date", amzDate)
	request.Header.Set("X-Amz-Content-Sha256", payloadHash)
	canonicalURI := request.URL.EscapedPath()
	canonicalHeaders := "host:" + request.URL.Host + "\n" + "x-amz-content-sha256:" + payloadHash + "\n" + "x-amz-date:" + amzDate + "\n"
	signedHeaders := "host;x-amz-content-sha256;x-amz-date"
	canonicalRequest := request.Method + "\n" + canonicalURI + "\n" + request.URL.RawQuery + "\n" + canonicalHeaders + "\n" + signedHeaders + "\n" + payloadHash
	scope := dateStamp + "/" + region + "/s3/aws4_request"
	stringToSign := "AWS4-HMAC-SHA256\n" + amzDate + "\n" + scope + "\n" + sha256Hex([]byte(canonicalRequest))
	signature := hex.EncodeToString(hmacSHA256(signingKey(provider.SecretAccessKey, dateStamp, region), []byte(stringToSign)))
	request.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential="+provider.AccessKeyID+"/"+scope+", SignedHeaders="+signedHeaders+", Signature="+signature)
}

func signingKey(secret string, dateStamp string, region string) []byte {
	kDate := hmacSHA256([]byte("AWS4"+secret), []byte(dateStamp))
	kRegion := hmacSHA256(kDate, []byte(region))
	kService := hmacSHA256(kRegion, []byte("s3"))
	return hmacSHA256(kService, []byte("aws4_request"))
}

func hmacSHA256(key []byte, data []byte) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write(data)
	return mac.Sum(nil)
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func objectURL(provider model.StorageProvider, objectKey string) string {
	if provider.PublicBaseURL == "" {
		return ""
	}
	return strings.TrimRight(provider.PublicBaseURL, "/") + "/" + strings.TrimLeft(objectKey, "/")
}

func normalizeUserStorageProvider(input StorageObjectProviderInput, ctx context.Context) model.StorageProvider {
	owner := "anonymous"
	if user, ok := UserFromContext(ctx); ok && user.ID != "" {
		owner = user.ID
	}
	return normalizeUserStorageProviderForOwner(input, owner)
}

func normalizeUserStorageProviderForOwner(input StorageObjectProviderInput, owner string) model.StorageProvider {
	enabled := true
	if input.Enabled != nil {
		enabled = *input.Enabled
	}
	return normalizeStorageProvider(model.StorageProvider{
		Name:            input.Name,
		Type:            input.Type,
		Endpoint:        input.Endpoint,
		Region:          input.Region,
		Bucket:          input.Bucket,
		BucketInHost:    input.BucketInHost,
		AccessKeyID:     input.AccessKeyID,
		SecretAccessKey: input.SecretAccessKey,
		PublicBaseURL:   input.PublicBaseURL,
		PathPrefix:      input.PathPrefix,
		Username:        input.Username,
		Password:        input.Password,
		Weight:          1,
		Enabled:         enabled,
		OwnerUserID:     owner,
	})
}

func userStorageProvidersForOwner(owner string) []model.StorageProvider {
	if owner == "" || owner == "anonymous" { return nil }
	config, found, err := repository.GetUserConfig(owner, "storage_provider")
	if err != nil || !found { return nil }
	inputs := readUserStorageProviders(config.StorageProvider)
	providers := make([]model.StorageProvider, 0, 2)
	if inputs.S3 != nil {
		input := *inputs.S3
		input.Type = model.StorageProviderTypeS3
		providers = append(providers, normalizeUserStorageProviderForOwner(input, owner))
	}
	if inputs.WebDAV != nil {
		input := *inputs.WebDAV
		input.Type = model.StorageProviderTypeWebDAV
		providers = append(providers, normalizeUserStorageProviderForOwner(input, owner))
	}
	return providers
}

func validateUserStorageProviderTypes(providers UserStorageProviders) error {
	s3Enabled := providers.S3 != nil && (providers.S3.Enabled == nil || *providers.S3.Enabled)
	webDAVEnabled := providers.WebDAV != nil && (providers.WebDAV.Enabled == nil || *providers.WebDAV.Enabled)
	if s3Enabled && webDAVEnabled {
		return safeMessageError{message: "S3/R2 与 WebDAV 不能同时启用"}
	}
	return nil
}

func findStorageProviderForObject(object model.StorageObject, providers []model.StorageProvider) (model.StorageProvider, bool) {
	if object.ProviderID == "" { return model.StorageProvider{}, false }
	for _, provider := range providers {
		if !storageProviderConfigured(provider) { continue }
		if object.StorageTarget == "" {
			if provider.ID == object.ProviderID && object.Bucket == provider.Bucket { return provider, true }
		} else if object.StorageTarget == storageTarget(provider) {
			return provider, true
		}
	}
	return model.StorageProvider{}, false
}

type listBucketResult struct {
	XMLName               xml.Name `xml:"ListBucketResult"`
	IsTruncated           bool     `xml:"IsTruncated"`
	NextContinuationToken string   `xml:"NextContinuationToken"`
	Contents              []struct {
		Size int64 `xml:"Size"`
	} `xml:"Contents"`
}

func extensionForContentType(contentType string) string {
	switch strings.ToLower(strings.Split(contentType, ";")[0]) {
	case "image/jpeg":
		return ".jpg"
	case "image/webp":
		return ".webp"
	case "image/png":
		return ".png"
	default:
		return ".bin"
	}
}
