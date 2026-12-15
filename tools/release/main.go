// Command release 一键交叉编译并打包多平台发布包。
//
// 默认输出到仓库根目录的 dist/：
//   - Windows 平台打成 .zip，其余打成 .tar.gz
//   - 每个包内含二进制与示例配置 config.yaml
//   - 汇总一份 SHA256SUMS 供下载页校验
//
// 用法（可在任意目录执行）：
//
//	go run ./tools/release
//	go run ./tools/release -out dist -version 1.2.3
package main

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/xieyuhua/apitoken/internal/model"
)

// platform 一个目标平台。
type platform struct {
	GOOS   string
	GOARCH string
}

func (p platform) String() string { return p.GOOS + "/" + p.GOARCH }

// platforms 发布的目标平台。改这里即可增删平台，无需动其余代码。
var platforms = []platform{
	{"windows", "amd64"},
	{"linux", "amd64"},
	{"linux", "arm64"},
	{"darwin", "amd64"},
	{"darwin", "arm64"},
}

// archiveFile 归档中的一个文件。
type archiveFile struct {
	name string
	data []byte
	mode int64
}

func main() {
	outDir := flag.String("out", "dist", "输出目录（相对仓库根目录）")
	version := flag.String("version", model.Version, "版本号，用于包名")
	flag.Parse()

	root, err := repoRoot()
	if err != nil {
		fatal(err)
	}
	if !filepath.IsAbs(*outDir) {
		*outDir = filepath.Join(root, *outDir)
	}
	if err := os.RemoveAll(*outDir); err != nil {
		fatal(fmt.Errorf("清理输出目录失败: %w", err))
	}
	if err := os.MkdirAll(*outDir, 0o755); err != nil {
		fatal(fmt.Errorf("创建输出目录失败: %w", err))
	}

	// 发布包内附带的示例配置（与仓库 config.yaml 保持一致）
	cfgData, err := os.ReadFile(filepath.Join(root, "config.yaml"))
	if err != nil {
		fatal(fmt.Errorf("读取 config.yaml 失败: %w", err))
	}

	fmt.Printf("打包 apitoken %s → %s\n", *version, *outDir)

	type result struct {
		archive string
		err     error
	}
	results := make([]result, len(platforms))
	var wg sync.WaitGroup
	for i, p := range platforms {
		wg.Add(1)
		go func(i int, p platform) {
			defer wg.Done()
			name, err := buildAndArchive(root, *outDir, *version, p, cfgData)
			results[i] = result{archive: name, err: err}
		}(i, p)
	}
	wg.Wait()

	var failed int
	var names []string
	for i, r := range results {
		if r.err != nil {
			failed++
			fmt.Fprintf(os.Stderr, "  [失败] %-15s %v\n", platforms[i], r.err)
			continue
		}
		names = append(names, filepath.Base(r.archive))
		fmt.Printf("  [完成] %-15s %s\n", platforms[i], filepath.Base(r.archive))
	}
	if failed > 0 {
		os.Exit(1)
	}

	// 校验和清单：文件名升序，格式与 sha256sum 兼容
	sort.Strings(names)
	var sums strings.Builder
	for _, name := range names {
		data, err := os.ReadFile(filepath.Join(*outDir, name))
		if err != nil {
			fatal(err)
		}
		h := sha256.Sum256(data)
		fmt.Fprintf(&sums, "%s  %s\n", hex.EncodeToString(h[:]), name)
	}
	if err := os.WriteFile(filepath.Join(*outDir, "SHA256SUMS"), []byte(sums.String()), 0o644); err != nil {
		fatal(err)
	}
	fmt.Printf("已生成 %d 个发布包与 SHA256SUMS\n", len(names))
}

// buildAndArchive 编译单个平台并归档，返回归档文件路径。
func buildAndArchive(root, outDir, version string, p platform, cfgData []byte) (string, error) {
	binName := "apitoken"
	if p.GOOS == "windows" {
		binName += ".exe"
	}

	tmp, err := os.MkdirTemp("", "apitoken-release-*")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(tmp)

	binPath := filepath.Join(tmp, binName)
	cmd := exec.Command("go", "build", "-trimpath", "-ldflags", "-s -w", "-o", binPath, "./cmd/gateway")
	cmd.Dir = root
	cmd.Env = append(os.Environ(),
		"GOOS="+p.GOOS,
		"GOARCH="+p.GOARCH,
		"CGO_ENABLED=0",
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		return "", fmt.Errorf("go build 失败: %v\n%s", err, strings.TrimSpace(string(out)))
	}
	binData, err := os.ReadFile(binPath)
	if err != nil {
		return "", err
	}

	files := []archiveFile{
		{binName, binData, 0o755},
		{"config.yaml", cfgData, 0o644},
	}

	ext := ".tar.gz"
	if p.GOOS == "windows" {
		ext = ".zip"
	}
	archivePath := filepath.Join(outDir, fmt.Sprintf("apitoken_%s_%s_%s%s", version, p.GOOS, p.GOARCH, ext))
	f, err := os.Create(archivePath)
	if err != nil {
		return "", err
	}
	defer f.Close()

	if ext == ".zip" {
		err = writeZip(f, files)
	} else {
		err = writeTarGz(f, files)
	}
	if err != nil {
		return "", err
	}
	return archivePath, nil
}

func writeZip(w io.Writer, files []archiveFile) error {
	zw := zip.NewWriter(w)
	now := time.Now()
	for _, fl := range files {
		hdr := &zip.FileHeader{
			Name:     fl.name,
			Method:   zip.Deflate,
			Modified: now,
		}
		hdr.SetMode(os.FileMode(fl.mode))
		fw, err := zw.CreateHeader(hdr)
		if err != nil {
			return err
		}
		if _, err := fw.Write(fl.data); err != nil {
			return err
		}
	}
	return zw.Close()
}

func writeTarGz(w io.Writer, files []archiveFile) error {
	gw := gzip.NewWriter(w)
	tw := tar.NewWriter(gw)
	now := time.Now()
	for _, fl := range files {
		if err := tw.WriteHeader(&tar.Header{
			Name:    fl.name,
			Mode:    fl.mode,
			Size:    int64(len(fl.data)),
			ModTime: now,
		}); err != nil {
			return err
		}
		if _, err := tw.Write(fl.data); err != nil {
			return err
		}
	}
	if err := tw.Close(); err != nil {
		return err
	}
	return gw.Close()
}

// repoRoot 定位仓库根目录（含 go.mod 的目录）：
// 优先从源码文件位置向上找，这样无论从哪个目录执行都能工作。
func repoRoot() (string, error) {
	_, file, _, ok := runtime.Caller(0)
	if ok {
		dir := filepath.Dir(file)
		for {
			if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
				return dir, nil
			}
			parent := filepath.Dir(dir)
			if parent == dir {
				break
			}
			dir = parent
		}
	}
	dir, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", fmt.Errorf("未找到 go.mod，请在仓库内执行")
		}
		dir = parent
	}
}

func fatal(err error) {
	fmt.Fprintln(os.Stderr, "错误:", err)
	os.Exit(1)
}
