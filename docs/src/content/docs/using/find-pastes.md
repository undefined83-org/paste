---
title: Find pastes
description: Browse your pastes and the public feed, and filter your own pastes by filename, ID or kind.
sidebar:
  order: 9
---

- **Pastes** in the top navigation (`/mine`) lists your own pastes, newest first.
- Use the filter bar on `/mine` (`?q=…` and `?kind=text|image|video|file`) to filter **your own**
  pastes by filename, paste ID, or kind. Global full-text search over paste bodies has been
  removed; filtering never reads paste contents and never returns other users' pastes.
- `/pastes` lists everyone's public pastes.

The API has `GET /api/pastes` (your own), `GET /api/pastes?scope=public` (the public feed), and
the deprecated `GET /api/search?q=…` (owner-only filename and ID metadata filter). MCP
`list_pastes` lists the caller's recent pastes with optional kind, visibility, and pagination
filters.
