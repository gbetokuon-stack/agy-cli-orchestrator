# Antigravity CLI Orchestrator (Codex & Claude)

Extension cho **Antigravity / VS Code** giúp model chính tự động điều phối **Codex CLI** và **Claude CLI** để gánh các tác vụ đọc repo, phân tích, review code, soạn nháp — giảm phình context và tiết kiệm token/quota Antigravity.

## Tính năng chính

- **Tự chia việc cho Codex CLI & Claude CLI**: Tích hợp sẵn MCP server (`dist/mcpServer.js`) và Antigravity Plugin (`AGENTS.md` + `SKILL.md`) để model chính tự động đẩy việc nặng context sang CLI phụ.
- **An toàn tuyệt đối (Read-only mặc định)**:
  - Mặc định mọi hội thoại chạy ở chế độ **Chỉ đọc** (`--sandbox read-only` với Codex, `--permission-mode plan` với Claude).
  - Khi bật **Chế độ Sửa** cho từng hội thoại, hệ thống ưu tiên model mạnh (`gpt-5.4` / `opus`) và tự động chạy `git status --short` + `git diff` sau khi CLI xong để agent chính rà lại toàn bộ thay đổi.
- **4 công tắc nhanh trên Sidebar**:
  1. **Bật / tắt toàn cục** (`globalEnabled`)
  2. **Ưu tiên Codex** (`preferCodex` — giao cả việc khó cho model mạnh)
  3. **Tự tắt ≤ 20%** (`autoDisableAt20` — tự ngắt Codex khi quota 5h còn ≤ 20%)
  4. **Đọc / Sửa theo hội thoại** (`read-only` / `edit` theo `conversationId`)
- **Theo dõi Quota 2 bên (Codex + Antigravity Gemini/3P)**:
  - Hiển thị đủ mốc **5h** & **Tuần**
  - Có **chế độ thu gọn** (Compact mode)
  - **Nhấp nháy vàng** (≤ 25%) / **đỏ** (≤ 10%) khi sắp hết quota
  - Nút **Login / Logout** Codex CLI ngay trong panel
- **Thống kê realtime & Song ngữ**:
  - Hiển thị lệnh đang chạy realtime + token mới / token cache theo từng model
  - Đổi nhanh **VI ⇄ EN** trong 1 click

## Cài đặt & Sử dụng

```bash
npm install
npm run build
npm test
```

1. Mở thư mục dự án trong Antigravity / VS Code và nhấn `F5` để chạy Extension Development Host (hoặc đóng gói bằng `npm run package`).
2. Mở icon **CLI Orchestrator** trên Activity Bar.
3. Nhấn **Cài / Cập nhật MCP & Rules** để tự động cài plugin vào `~/.gemini/config/plugins/agy-cli-orchestrator/`.

## Cấu trúc dự án

- `src/extension.ts` — Entry point, đăng ký Sidebar View & commands
- `src/sidebarProvider.ts` — Webview Sidebar UI (4 công tắc, dual quota, realtime stats, VI/EN)
- `src/stateStore.ts` — Lưu trạng thái dùng chung (`~/.agy-cli-orchestrator/state.json`)
- `src/cliRunner.ts` — Thực thi `codex exec` / `claude -p`, bóc tách token & `git diff`
- `src/quotaTracker.ts` — Đọc quota 5h & Tuần của Codex CLI & Antigravity
- `src/mcpServer.ts` — Stdio MCP server (`orchestrator_status`, `delegate_to_codex`, `delegate_to_claude`)
- `src/antigravityIntegration.ts` — Cài đặt MCP config, `AGENTS.md`, `SKILL.md` vào Antigravity
