#!/bin/sh
# Keep Gecko diagnostics available for failed local workflow runs.
exec "$LLM_FOR_ZOTERO_HEADLESS_BIN" "$@" 2>".scaffold/zotero-stderr.log"
