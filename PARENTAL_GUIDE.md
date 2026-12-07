# Parental Guide

A $5 / 30 day pass that lets a parent link their child's own WhatsApp number in **read-only guardian mode** and get safety alerts and summaries. Engine: `lib/parental.js`. API: `/api/parental/*` in `app.js`. UI: `public/js/parental.js` + `public/css/parental.css`.

## Pages in the web app

| Route | What it shows |
| --- | --- |
| `#/parental` | Pass status, one card per linked child (status, risk, today's counts, alerts to review), "Add a child" |
| `#/parental?child=<id>` | **Summary**: totals, daily activity bars (1/7/14/30 days), busiest hours, what was flagged, who they talk to most (new/trusted badges) |
| `#/parental?child=<id>&tab=alerts` | **Alerts**: flagged items with severity, snippet, parent advice, "Mark reviewed" |
| `#/parental?child=<id>&tab=chats` | **Conversations**: only readable when visibility is set to Full, otherwise explains why it is private |
| `#/parental?child=<id>&tab=settings` | Name, age group, sensitivity, alert level, quiet hours, summary schedule, trusted numbers, watch words, email/snippet/child-notice toggles, visibility, reconnect, data export, stop and delete |

"Link a device" (New bot dialog) has a **Regular account / Parental Guide** switch that runs the guardian pairing flow (child name and age, consent checkboxes, pairing code typed on the child's phone).

## Privacy defaults
Summary and flagged messages only. Full conversation view is a deliberate per-child choice and the child is told. Stopping monitoring deletes everything collected for that child.
