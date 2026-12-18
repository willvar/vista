package provider

import (
	"slices"
	"testing"
)

func TestSpecializedOutputsAreRetainedWithoutBecomingChat(t *testing.T) {
	draft := `{"openrouter":{"id":"openrouter","models":{
 "chat":{"id":"chat","name":"Text and image reply","modalities":{"input":["text"],"output":["text","image"]}},
 "judge":{"id":"judge","name":"Decision","type":"decision","modalities":{"input":["text","image"],"output":["text"]}},
 "movie":{"id":"movie","name":"Video","type":"video","modalities":{"input":["text","image"],"output":["video"]}}}}}`
	c, err := decodeModelsDevCatalog([]byte(draft))
	if err != nil {
		t.Fatal(err)
	}
	if len(c.Providers["openrouter"]) != 1 || !slices.Equal(c.Providers["openrouter"]["chat"].Output, []string{"text", "image"}) {
		t.Fatal("specialized models entered the conversation directory or outputs were lost")
	}
	judge, ok := c.Specialized["openrouter"]["judge"]
	if !ok || judge.Kind != "decision" || !slices.Equal(judge.Output, []string{"text"}) {
		t.Fatal("decision output metadata lost")
	}
	movie, ok := c.Specialized["openrouter"]["movie"]
	if !ok || movie.Kind != "video" || !slices.Contains(movie.Input, "image") {
		t.Fatal("video output metadata lost")
	}
	previous := c.Revision
	movie.Input = []string{"text"}
	c.Specialized["openrouter"]["movie"] = movie
	if next, err := c.revision(); err != nil || next == previous {
		t.Fatalf("media-only catalog change did not change the revision: %v", err)
	}
}

func TestLegacyTypedRowsAreSelectableWithoutAFullMediaSnapshot(t *testing.T) {
	snapshot := &ModelCatalogSnapshot{data: modelCatalogFile{
		Providers: map[string]map[string]CatalogModel{
			"openai": {"uncategorized-spelling": {Name: "Catalog Image", API: "openai-responses"}},
		},
		Types: map[string]map[string]string{
			"openai": {"uncategorized-spelling": "image", "image-in-name": "chat"},
		},
	}}
	rows := snapshot.specializedModels("openai", "image")
	if len(rows) != 1 || rows[0].ID != "uncategorized-spelling" || rows[0].Name != "Catalog Image" {
		t.Fatalf("lost legacy classification or provider name: %+v", rows)
	}
}

func TestSpecializedModelsReadNamesSeparatelyFromRoutingMetadata(t *testing.T) {
	snapshot := &ModelCatalogSnapshot{data: modelCatalogFile{
		Providers: map[string]map[string]CatalogModel{"google": {
			"b": {Name: "Catalog B", API: "google-generative-ai", Input: []string{"text"}},
		}},
		Specialized: map[string]map[string]OutputMetadata{"google": {
			"a": {ID: "a", Name: " Upstream-A ", Kind: "video", Input: []string{"text", "image"}},
			"b": {ID: "b", Name: " b ", Kind: "video"},
			"c": {ID: "c", Kind: "video"},
		}},
	}}
	rows := snapshot.specializedModels("google", "video")
	if len(rows) != 3 || rows[0].Name != "Upstream-A" || rows[1].Name != "Catalog B" || rows[2].Name != "c" || !slices.Equal(rows[0].Input, []string{"text", "image"}) || len(rows[1].Input) != 0 {
		t.Fatalf("display names did not follow catalog priority independently of routing: %+v", rows)
	}
}

func TestRecordedCatalogIncludesOpenRouterMediaAndDecisions(t *testing.T) {
	if len(SpecializedModels("openrouter", "image")) == 0 || len(SpecializedModels("openrouter", "video")) == 0 || len(SpecializedModels("openrouter", "decision")) == 0 {
		t.Fatal("recorded catalog lost OpenRouter image, video, or decision choices")
	}
}
