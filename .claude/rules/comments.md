# Comments

- Comment only where a logical decision or technical trade-off is made:
  why this chunk size, why this lock, why this ordering.
- One line where possible. No multi-line essays, no banners, no JSDoc
  that repeats the signature.
- Never restate what the code says (`// increment i`).
- A deliberate simplification with a known ceiling names the ceiling and
  the upgrade path in one line.
- Delete a comment the moment the code it explains changes.
