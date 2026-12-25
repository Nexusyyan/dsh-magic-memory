//go:build windows

/*
 * Zero-dependency Windows Named Pipe thin client for Antigravity (AGY) lifecycle hooks.
 *
 * Connects to the persistent `magic-memoryd` Named Pipe (`\\.\pipe\magic-memory-hook-<sha12>`)
 * using the V2 length-framed protocol (`V2\t<bodyBytes>\t<pluginRoot>\t<dbPath>\n<bodyBytes>`)
 * so Windows hooks bypass Node.js cold-start overhead while preserving strict fail-open fallback
 * to standalone `node ./dist/hook-agy.mjs`.
 */
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

const (
	maxStdinBytes       = 2 * 1024 * 1024
	maxRespBytes        = 4 * 1024 * 1024
	daemonIOTimeout     = 6 * time.Second
	nodeFallbackTimeout = 10 * time.Second
	errorPipeBusy       = syscall.Errno(231)
)

var (
	kernel32          = syscall.NewLazyDLL("kernel32.dll")
	procWaitNamedPipe = kernel32.NewProc("WaitNamedPipeW")
	procCancelIoEx    = kernel32.NewProc("CancelIoEx")
)

func failOpenExit() {
	_, _ = os.Stdout.WriteString("{}\n")
	os.Exit(0)
}

func resolveSharedHome() string {
	for _, key := range []string{"MAGIC_MEMORY_PROFILE", "MAGIC_MEMORY_HOME"} {
		if envHome := strings.TrimSpace(os.Getenv(key)); envHome != "" {
			if abs, err := filepath.Abs(envHome); err == nil {
				return abs
			}
			return envHome
		}
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ""
	}
	return filepath.Join(home, ".magic-memory")
}

func readDaemonStatePipePath(sharedHome string) string {
	if sharedHome == "" {
		return ""
	}
	data, err := os.ReadFile(filepath.Join(sharedHome, "daemon.json"))
	if err != nil {
		return ""
	}
	var obj struct {
		HookSocketPath string `json:"hookSocketPath"`
	}
	if err := json.Unmarshal(data, &obj); err != nil {
		return ""
	}
	return strings.TrimSpace(obj.HookSocketPath)
}

func resolvePipeCandidates() []string {
	if explicit := strings.TrimSpace(os.Getenv("MAGIC_MEMORY_HOOK_SOCK")); explicit != "" {
		return []string{explicit}
	}
	sharedHome := resolveSharedHome()
	if sharedHome == "" {
		return nil
	}
	var out []string
	sum := sha256.Sum256([]byte(strings.ToLower(sharedHome)))
	derived := `\\.\pipe\magic-memory-hook-` + hex.EncodeToString(sum[:])[:12]
	out = append(out, derived)
	if fromState := readDaemonStatePipePath(sharedHome); fromState != "" && fromState != derived {
		out = append(out, fromState)
	}
	return out
}

type pipeHandleGuard struct {
	mu        sync.Mutex
	file      *os.File
	handle    syscall.Handle
	cancelled bool
	closed    bool
}

func (g *pipeHandleGuard) attach(file *os.File, handle syscall.Handle) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.cancelled {
		_ = file.Close()
		return false
	}
	g.file = file
	g.handle = handle
	return true
}

func (g *pipeHandleGuard) closeNormal() {
	g.mu.Lock()
	file := g.file
	alreadyClosed := g.closed
	g.closed = true
	g.handle = 0
	g.file = nil
	g.mu.Unlock()
	if !alreadyClosed && file != nil {
		_ = file.Close()
	}
}

func (g *pipeHandleGuard) cancelAndClose() {
	g.mu.Lock()
	g.cancelled = true
	handle := g.handle
	file := g.file
	alreadyClosed := g.closed
	g.closed = true
	g.handle = 0
	g.file = nil
	g.mu.Unlock()
	if !alreadyClosed {
		if handle != 0 {
			_, _, _ = procCancelIoEx.Call(uintptr(handle), 0)
		}
		if file != nil {
			_ = file.Close()
		}
	}
}

func openNamedPipe(pipePath string, stopCh <-chan struct{}) (*os.File, syscall.Handle, error) {
	p16, err := syscall.UTF16PtrFromString(pipePath)
	if err != nil {
		return nil, 0, err
	}
	deadline := time.Now().Add(300 * time.Millisecond)
	for {
		select {
		case <-stopCh:
			return nil, 0, syscall.ECANCELED
		default:
		}
		handle, err := syscall.CreateFile(
			p16,
			syscall.GENERIC_READ|syscall.GENERIC_WRITE,
			0,
			nil,
			syscall.OPEN_EXISTING,
			0,
			0,
		)
		if err == nil {
			return os.NewFile(uintptr(handle), pipePath), handle, nil
		}
		if err != errorPipeBusy || time.Now().After(deadline) {
			return nil, 0, err
		}
		_, _, _ = procWaitNamedPipe.Call(uintptr(unsafe.Pointer(p16)), uintptr(100))
	}
}

func tryDaemonPipe(stdinBytes []byte) bool {
	explicitSock := strings.TrimSpace(os.Getenv("MAGIC_MEMORY_HOOK_SOCK"))
	dbEnv := strings.TrimSpace(os.Getenv("MAGIC_MEMORY_DB"))
	if dbEnv != "" && explicitSock == "" {
		return false
	}

	candidates := resolvePipeCandidates()
	if len(candidates) == 0 {
		return false
	}

	pluginRoot := strings.TrimSpace(os.Getenv("PLUGIN_ROOT"))
	header := buildV2FrameHeader(len(stdinBytes), pluginRoot, dbEnv)

	stopCh := make(chan struct{})
	resultCh := make(chan []byte, 1)
	guard := &pipeHandleGuard{}

	go func() {
		var pipeFile *os.File
		var pipeHandle syscall.Handle
		for _, cand := range candidates {
			select {
			case <-stopCh:
				resultCh <- nil
				return
			default:
			}
			f, h, err := openNamedPipe(cand, stopCh)
			if err == nil {
				pipeFile = f
				pipeHandle = h
				break
			}
		}
		if pipeFile == nil {
			resultCh <- nil
			return
		}
		if !guard.attach(pipeFile, pipeHandle) {
			resultCh <- nil
			return
		}
		defer guard.closeNormal()

		if _, err := pipeFile.Write([]byte(header)); err != nil {
			resultCh <- nil
			return
		}
		if _, err := pipeFile.Write(stdinBytes); err != nil {
			resultCh <- nil
			return
		}

		// Read one newline-delimited JSON response immediately (avoids ~61ms Windows libuv Named Pipe EOF teardown delay).
		reader := bufio.NewReader(io.LimitReader(pipeFile, maxRespBytes))
		resp, err := reader.ReadBytes('\n')
		if (err != nil && err != io.EOF) || len(resp) == 0 {
			resultCh <- nil
			return
		}
		trimmed := bytes.TrimSpace(resp)
		if len(trimmed) == 0 || trimmed[0] != '{' {
			resultCh <- nil
			return
		}
		resultCh <- trimmed
	}()

	timer := time.NewTimer(daemonIOTimeout)
	defer timer.Stop()

	select {
	case trimmed := <-resultCh:
		if len(trimmed) == 0 {
			return false
		}
		_, _ = os.Stdout.Write(trimmed)
		_, _ = os.Stdout.WriteString("\n")
		return true
	case <-timer.C:
		close(stopCh)
		guard.cancelAndClose()
		return false
	}
}

func resolveFallbackScript() string {
	if pluginRoot := strings.TrimSpace(os.Getenv("PLUGIN_ROOT")); pluginRoot != "" {
		cand := filepath.Join(pluginRoot, "dist", "hook-agy.mjs")
		if _, err := os.Stat(cand); err == nil {
			return cand
		}
	}
	if _, err := os.Stat(filepath.Join("dist", "hook-agy.mjs")); err == nil {
		return filepath.Join("dist", "hook-agy.mjs")
	}
	if exe, err := os.Executable(); err == nil {
		cand := filepath.Join(filepath.Dir(exe), "hook-agy.mjs")
		if _, err := os.Stat(cand); err == nil {
			return cand
		}
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		cand := filepath.Join(home, ".gemini", "config", "plugins", "magic-memory", "dist", "hook-agy.mjs")
		if _, err := os.Stat(cand); err == nil {
			return cand
		}
	}
	return ""
}

func runNodeFallback(stdinBytes []byte) {
	script := resolveFallbackScript()
	if script == "" {
		failOpenExit()
	}
	ctx, cancel := context.WithTimeout(context.Background(), nodeFallbackTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", script)
	cmd.Stdin = bytes.NewReader(stdinBytes)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		failOpenExit()
	}
}

func main() {
	if os.Getenv("AGY_INTERNAL_INVOCATION") == "1" || os.Getenv("MAGIC_MEMORY_INTERNAL") == "1" {
		failOpenExit()
	}

	if fi, err := os.Stdin.Stat(); err == nil && (fi.Mode()&os.ModeCharDevice) != 0 {
		failOpenExit()
	}

	stdinBytes, err := io.ReadAll(io.LimitReader(os.Stdin, maxStdinBytes))
	if err != nil || len(bytes.TrimSpace(stdinBytes)) == 0 {
		failOpenExit()
	}

	if tryDaemonPipe(stdinBytes) {
		return
	}
	runNodeFallback(stdinBytes)
}
