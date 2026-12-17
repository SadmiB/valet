#!/usr/bin/env python3
"""UserPromptSubmit hook: name the session after the ticket when a prompt launches ship-ticket.

The ship-ticket workflow cannot rename the session itself (log() only labels the run
in /workflows), so the title is set here via hookSpecificOutput.sessionTitle.
"""
import json
import re
import sys

try:
    prompt = json.load(sys.stdin).get("prompt", "") or ""
except Exception:
    sys.exit(0)

if not re.search(r"ship[-_ ]ticket", prompt, re.I):
    sys.exit(0)

tickets = list(dict.fromkeys(re.findall(r"\b([A-Z][A-Z0-9]{1,9}-\d+)\b", prompt)))
if not tickets:
    sys.exit(0)

title = " + ".join(tickets[:3]) + " ship-ticket"
repos = list(dict.fromkeys(re.findall(r"/Workspace/peterpark/([A-Za-z0-9._-]+)", prompt)))
repos = [r for r in repos if r != ".claude"]
if repos:
    title += " · " + ", ".join(repos[:2])

print(json.dumps({"hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "sessionTitle": title[:80]}}))
