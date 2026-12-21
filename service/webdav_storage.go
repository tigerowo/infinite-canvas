package service

import (
	"encoding/xml"
	"io"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"

	"github.com/studio-b12/gowebdav"
	"github.com/tigerowo/infinite-canvas/model"
	"golang.org/x/sync/singleflight"
)

type webDAVClient struct {
    *gowebdav.Client
    root string
    transport http.RoundTripper
}

func newWebDAVClient(provider model.StorageProvider) (*webDAVClient, error) {
	parsed, err := url.Parse(strings.TrimSpace(provider.Endpoint))
	if err != nil || parsed.Host == "" {
		return nil, errors.New("WebDAV 地址无效")
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return nil, errors.New("WebDAV 地址只支持 HTTP 或 HTTPS")
	}
	if parsed.User != nil || parsed.Fragment != "" {
		return nil, errors.New("WebDAV 地址不能包含账号、密码或片段")
	}
	root := parsed.Scheme + "://" + parsed.Host + parsed.Path
	client := gowebdav.NewClient(strings.TrimRight(root, "/"), provider.Username, provider.Password)
	transport := SafeProxyHTTPClient().Transport
	if provider.AllowPrivateNetwork {
		directTransport := http.DefaultTransport.(*http.Transport).Clone()
		directTransport.Proxy = nil
		transport = directTransport
	}
	client.SetTransport(transport)
	client.SetTimeout(5 * time.Minute)
	return &webDAVClient{client, root, transport}, nil
}

func cleanStoragePath(value string) (string, error) {
	parts := strings.Split(strings.Trim(value, "/"), "/")
	for _, part := range parts {
		if part == "" || part == "." || part == ".." {
			return "", errors.New("远程目录格式不正确")
		}
	}
	return strings.Join(parts, "/"), nil
}

var webDAVMkdir singleflight.Group

func putWebDAVObject(provider model.StorageProvider, objectKey string, data []byte) error {
	client, err := newWebDAVClient(provider)
	if err != nil {
		return err
	}
	remotePath, err := cleanStoragePath(objectKey)
	if err != nil {
		return err
	}
    dir := path.Dir(remotePath)
    key := fmt.Sprintf("%q:%q:%q:%t:%q", client.root, provider.Username, provider.Password, provider.AllowPrivateNetwork, dir)
    for delay := 50*time.Millisecond; ; delay *= 2 {
        ready, err, _ := webDAVMkdir.Do(key, func() (any, error) { return client, client.MkdirAll(dir, 0o755) })
        if err == nil { err = ready.(*webDAVClient).Write(remotePath, data, 0o644) }
        if !gowebdav.IsErrCode(err, http.StatusLocked) || delay > 3200*time.Millisecond { return err }
        time.Sleep(delay)
    }
}

func getWebDAVObjectStream(provider model.StorageProvider, objectKey string, size int64, rangeHeader string) (storageObjectStream, error) {
	client, err := newWebDAVClient(provider)
	if err != nil {
		return storageObjectStream{}, err
	}
	remotePath, err := cleanStoragePath(objectKey)
	if err != nil {
		return storageObjectStream{}, err
	}
	if byteRange, ok := parseStorageByteRange(rangeHeader, size); ok {
		stream, rangeErr := client.ReadStreamRange(remotePath, byteRange.offset, byteRange.length)
		if rangeErr == nil {
			return storageObjectStream{
				Body: stream, StatusCode: 206, ContentLength: byteRange.length,
				ContentRange: fmt.Sprintf("bytes %d-%d/%d", byteRange.offset, byteRange.offset+byteRange.length-1, size), AcceptRanges: true,
			}, nil
		}
	}
	stream, err := client.ReadStream(remotePath)
	if err != nil {
		return storageObjectStream{}, err
	}
	return storageObjectStream{Body: stream, StatusCode: 200, ContentLength: size, AcceptRanges: true}, nil
}

func deleteWebDAVObject(provider model.StorageProvider, objectKey string) error {
	client, err := newWebDAVClient(provider)
	if err != nil {
		return err
	}
	remotePath, err := cleanStoragePath(objectKey)
	if err != nil {
		return err
	}
	if err := client.Remove(remotePath); err != nil {
		return err
	}

	root, err := cleanStoragePath(provider.PathPrefix)
	if err != nil {
		return err
	}
	for directory := path.Dir(remotePath); strings.HasPrefix(directory, root+"/"); directory = path.Dir(directory) {
		items, err := client.ReadDir(directory)
		if err != nil || len(items) != 0 || !client.removeEmptyDirectory(provider, directory) {
			break
		}
	}
	return nil
}

// WebDAV DELETE 会递归删除目录。先独占，再确认目录里只有自身，最后带锁令牌删除。
func (c *webDAVClient) removeEmptyDirectory(p model.StorageProvider, directory string) bool {
    target := gowebdav.PathEscape(gowebdav.Join(c.root, directory+"/"))
    h := http.Client{Transport:c.transport, Timeout:3*time.Second,
        CheckRedirect:func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
    send := func(method, body string, headers http.Header) (*http.Response, error) {
        req, err := http.NewRequest(method,target,strings.NewReader(body))
        if err != nil {return nil,err}
        req.Header = headers
        req.SetBasicAuth(p.Username,p.Password)
        return h.Do(req)
    }
    const lock = `<lockinfo xmlns="DAV:"><lockscope><exclusive/></lockscope><locktype><write/></locktype></lockinfo>`
    res, err := send("LOCK",lock,http.Header{"Content-Type":{"application/xml"},"Depth":{"infinity"},"If-Match":{"*"},"Timeout":{"Second-5"}})
    if err!=nil {return false}
    res.Body.Close()
    token:=res.Header.Get("Lock-Token")
    if len(token)<3 || token[0]!='<' || token[len(token)-1]!='>' || strings.ContainsAny(token[1:len(token)-1],"<> ()") {return false}
    defer func(){
        if r,err:=send("UNLOCK","",http.Header{"Lock-Token":{token}}); err==nil{r.Body.Close()}
    }()
    if res.StatusCode!=http.StatusOK {return false}
    res,err=send("PROPFIND",`<propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>`,http.Header{"Depth":{"1"},"Content-Type":{"application/xml"}})
    if err!=nil {return false}
    defer res.Body.Close()
    var list struct {
        XMLName xml.Name `xml:"DAV: multistatus"`
        Items []struct {
            Href string `xml:"href"`
            Collection *struct{} `xml:"propstat>prop>resourcetype>collection"`
        } `xml:"response"`
    }
    if res.StatusCode!=207 || xml.NewDecoder(io.LimitReader(res.Body,65536)).Decode(&list)!=nil || len(list.Items)!=1 || list.Items[0].Collection==nil {return false}
    self,err:=url.Parse(list.Items[0].Href)
    if err!=nil || path.Clean(self.Path)!=path.Clean(res.Request.URL.Path) {return false}
    res,err=send("DELETE","",http.Header{"If":{"("+token+")"}})
    if err!=nil{return false}
    res.Body.Close()
    return res.StatusCode==204 || res.StatusCode==200
}

func measureWebDAVProvider(provider model.StorageProvider) (int64, error) {
	client, err := newWebDAVClient(provider)
	if err != nil {
		return 0, err
	}
	root, err := cleanStoragePath(provider.PathPrefix)
	if err != nil {
		return 0, err
	}
	bytes, err := measureWebDAVDirectory(client.Client, root)
	if gowebdav.IsErrNotFound(err) {
		return 0, nil
	}
	return bytes, err
}

func measureWebDAVDirectory(client *gowebdav.Client, directory string) (int64, error) {
	items, err := client.ReadDir(directory)
	if err != nil {
		return 0, err
	}
	var total int64
	for _, item := range items {
		child := path.Join(directory, item.Name())
		if item.IsDir() {
			bytes, err := measureWebDAVDirectory(client, child)
			if err != nil {
				return 0, err
			}
			total += bytes
			continue
		}
		total += item.Size()
	}
	return total, nil
}
