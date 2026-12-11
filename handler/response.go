package handler

import (
	"encoding/json"
	"log"
	"net/http"
	"strconv"

	"github.com/tigerowo/infinite-canvas/model"
)

type response struct {
	Code int    `json:"code"`
	Data any    `json:"data"`
	Msg  string `json:"msg"`
}

func OK(w http.ResponseWriter, data any) {
	writeJSON(w, response{Code: 0, Data: data, Msg: "ok"})
}

func Fail(w http.ResponseWriter, msg string) {
	writeJSON(w, response{Code: 1, Data: nil, Msg: msg})
}

func FailWithStatus(w http.ResponseWriter, status int, msg string) {
	writeJSONWithStatus(w, status, response{Code: 1, Data: nil, Msg: msg})
}

func writeJSONWithStatus(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func FailError(w http.ResponseWriter, err error) {
	log.Printf("request failed: %v", err)
	if safe, ok := err.(interface{ SafeMessage() string }); ok {
		Fail(w, safe.SafeMessage())
		return
	}
	Fail(w, "操作失败")
}

func writeJSON(w http.ResponseWriter, value any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(value)
}

func parseQuery(r *http.Request) model.Query {
	q := r.URL.Query()
	page, _ := strconv.Atoi(q.Get("page"))
	pageSize, _ := strconv.Atoi(q.Get("pageSize"))
	return model.Query{
		Keyword:  q.Get("keyword"),
		Date:     q.Get("date"),
		Tags:     q["tag"],
		Category: q.Get("category"),
		Exclude:  q["exclude"],
		SkipTags: q.Get("skipTags") == "1" || q.Get("skipTags") == "true",
		Type:     q.Get("type"),
		Page:     page,
		PageSize: pageSize,
	}
}
