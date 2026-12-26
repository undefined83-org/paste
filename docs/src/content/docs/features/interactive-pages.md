---
title: Interactive HTML pages
description: Run a complete HTML document as a sandboxed page inside a paste.
sidebar:
  order: 5
---

A paste can hold a small HTML app, such as a chart, a calculator or a demo, that runs in
the page instead of showing as source. It is off for every paste until its owner turns it on.

## Turn it on

- In Create or Edit, switch on **Run as a page**, or use the owner's strip beside a saved
  HTML source.
- Through the API or MCP, send `"live": true` on create or update.

The paste must be one complete `<html>…</html>` document, optionally preceded by
`<!doctype html>`, and at most 1 MiB. In Markdown, a fence whose info string is `html live`
runs that block, and each block gets its own **Source** switch. Ordinary `html` fences stay
code. Anything else still publishes, as source.

Responses report `live_status`: `off`, `ready`, `not_html`, `too_large`, `unavailable` or
`site_disabled`. `ready` means the page can run, not that its scripts work.

## What a page can do

The page runs in a sandboxed frame with its own opaque origin. It can run inline scripts and
styles and use `data:` images, fonts and media. It cannot read Paste's cookies or your
session, reach the parent page, submit forms, or load anything from the network. The page is
served from `/{id}/page` with the same visibility and password checks as the paste.

## Switch it off for the whole site

An admin can turn off **Run HTML pages** under **Live pages** on **Moderate**. Every page then
shows as source, and the per-paste choices are kept for when it is turned back on.
