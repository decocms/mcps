# Figma File

## Project Description

**Figma File** reads Figma designs from a `.fig` export instead of the Figma API, so it works with any seat (View included) and has no rate limit. It runs as a remote MCP App at `https://sites-figma-file.deco.site/api/mcp`. The code lives in its own repository (`decocms/figma-file`); this folder only lists it in the registry.

### Key Features
- Import: a guided screen shows how to export the file (File → Save local copy) and uploads it
- Read: pages, layers, texts, styles and component properties
- Render: any node to PNG, without Figma

## Setup

Install it in Studio and pick an **Object Storage** connection in the app's configuration: the imported files are kept there. It needs no token of its own.

An import is a snapshot: when the design changes in Figma, import it again.

## License

Proprietary (deco).
