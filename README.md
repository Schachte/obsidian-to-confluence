# Obsidian Confluence Publish

Publish Obsidian notes to Confluence with cloudflared authentication.

## Features

- Publish single notes or entire folders
- Auto-update existing pages or create new ones
- Upload embedded images
- Convert Obsidian markdown to Confluence format (wiki links, callouts, code blocks, tables, tasks)
- Cloudflared SSO authentication

## Screenshot 
_Obsidian Control Panel_

<img width="50%" src="./screenshot.png"/>

---

## Prerequisites

- Node.js 18+
- [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-apps/install-and-setup/installation/)

## Build & Install

```bash
npm install
npm run build
```

**Option 1** - Deploy to vault (build + install):
```bash
OBSIDIAN_VAULT="/path/to/vault" npm run deploy
```

**Option 2** - Auto-detect vault:
```bash
npm run install:auto
```

**Option 3** - Manual copy:
```bash
mkdir -p "/path/to/vault/.obsidian/plugins/confluence-publish"
cp dist/main.js dist/styles.css manifest.json "/path/to/vault/.obsidian/plugins/confluence-publish/"
```

## Setup

1. (optional if using Access) Authenticate: `cloudflared access login https://your-confluence-url.com`
2. Enable plugin in Obsidian: Settings → Community Plugins → Confluence Publish
3. Configure: Settings → Confluence Publish (URL, space key, parent page ID)

## Usage

- **Ribbon icon**: Click cloud icon to publish current note
- **Command palette** (`Cmd/Ctrl+P`):
  - "Test connection"
  - "Publish to Confluence"
  - "Publish with confirmation"
  - "Publish folder"

## Development

```bash
npm run dev
npm run build 
```
