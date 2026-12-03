package config

import (
	"regexp"
	"strings"
	"unicode"
)

var folderToken = regexp.MustCompile(`\{(artist|album|year|id|codec)\}`)
var folderDevice = regexp.MustCompile(`(?i)^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(COM|LPT)[0-9¹²³])$`)

// Empty selects the existing layout. Otherwise this is exactly one folder
// component underneath the artist directory, never a path or a track name.
func ValidateFolderTemplate(template string) bool {
	if template == "" {
		return true
	}
	if len(template) > 256 || strings.Trim(strings.TrimSpace(template), ". ") == "" ||
		strings.ContainsAny(template, `/\<>:"|?*`) || strings.IndexFunc(template, unicode.IsControl) >= 0 {
		return false
	}
	return !strings.ContainsAny(folderToken.ReplaceAllString(template, ""), "{}")
}

// Metadata, including any fallback, is untrusted even when the template has
// been validated. Windows device names are reserved even with an extension.
func safeFolderComponent(candidates ...string) string {
	for _, raw := range candidates {
		name := boundedPathComponent(raw)
		if name != "" {
			if folderDevice.MatchString(strings.TrimRight(strings.SplitN(name, ".", 2)[0], " ")) {
				return boundedPathComponent("_" + name)
			}
			return name
		}
	}
	return "collection"
}

func RenderCollectionFolder(template, artist, album, year, id, codec string) string {
	name := strings.NewReplacer("{artist}", artist, "{album}", album, "{year}", year, "{id}", id, "{codec}", codec).Replace(template)
	return safeFolderComponent(name, album, "collection-"+id)
}

func SafeArtistFolder(name string) string {
	return safeFolderComponent(name, "artist")
}
