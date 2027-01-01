package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"

	appconfig "github.com/Andrew05213/applemusic_downloader/internal/config"
)

// Download root and artist hierarchy remain independent of the leaf template.
func collectionParent(name string) string {
	if Config.FolderFormat != "" && Config.ArtistFolderFormat != "" {
		name = appconfig.SafeArtistFolder(name)
	}
	return filepath.Join(collectionRoot(), forbiddenNames.ReplaceAllString(name, "_"))
}

func collectionRoot() string {
	if dl_aac {
		return Config.AacSaveFolder
	}
	if dl_atmos {
		return Config.AtmosSaveFolder
	}
	return Config.AlacSaveFolder
}

// Do not let a pre-existing artist/collection symlink (including a Windows
// junction) redirect a custom template. Check the root prepared by the job
// and each child with Lstat before descending to create the next component.
func ensureCollectionDirectory(path string) error {
	if Config.FolderFormat == "" {
		return os.MkdirAll(path, os.ModePerm)
	}
	current := filepath.Clean(collectionRoot())
	relative, err := filepath.Rel(current, path)
	if err != nil || !filepath.IsLocal(relative) || relative == "." {
		return errors.New("invalid collection directory")
	}
	plainDirectory := func(name string) error {
		info, err := os.Lstat(name)
		if err != nil {
			return err
		}
		if !info.IsDir() || info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
			return errors.New("collection path is not a plain directory")
		}
		return nil
	}
	if err := plainDirectory(current); err != nil {
		return err
	}
	for _, component := range strings.Split(relative, string(filepath.Separator)) {
		current = filepath.Join(current, component)
		if err := os.Mkdir(current, os.ModePerm); err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
		if err := plainDirectory(current); err != nil {
			return err
		}
	}
	return nil
}

func releaseYear(date string) string {
	if len(date) >= 4 && strings.Trim(date[:4], "0123456789") == "" {
		return date[:4]
	}
	return ""
}

func collectionFolderName(legacy, artist, title, date, id, codec string) string {
	if Config.FolderFormat != "" {
		return appconfig.RenderCollectionFolder(Config.FolderFormat, artist, title, releaseYear(date), id, codec)
	}
	// Preserve the established output spelling when no override is selected.
	if strings.HasSuffix(legacy, ".") {
		legacy = strings.ReplaceAll(legacy, ".", "")
	}
	return strings.TrimSpace(legacy)
}
