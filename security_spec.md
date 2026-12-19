# BoardLingo Firestore Security Specification

## 1. Data Invariants
1. **Strict Owner Isolation (Zero PII Leak)**: Every document under `/users/{userId}`, `/users/{userId}/vocab/{vocabId}`, and `/users/{userId}/lessons/{lessonId}` is readable and writable exclusively by the verified owner (`request.auth.uid == userId && request.auth.token.email_verified == true`).
2. **Master Gate Parent Existence**: No `vocab` or `lessons` document may be created, updated, or read unless the parent `/users/{userId}` document exists and belongs to `request.auth.uid`.
3. **Immutable Identity & Temporal Integrity**: `userId` and `createdAt` are strictly immutable after creation. `createdAt == request.time` on create; `updatedAt == request.time` on create and update.
4. **Terminal State Locking**: Once a `StudyLesson` reaches `status == 'archived'`, no further updates are permitted.
5. **Bounded Arrays & String Lengths**: All strings enforce exact blueprint `maxLength` bounds; arrays enforce strict maximum sizes (`collocations <= 6`, `grammarNotes <= 8`, `targetTerms <= 25`, `dialogueLines <= 24`) with element-type guards.
6. **No Shadow Fields**: `create` enforces `hasAll` + `hasOnly`; `update` enforces `isValid[Entity](incoming())` AND action-scoped `affectedKeys().hasOnly(...)`.

## 2. The "Dirty Dozen" Adversarial Payloads
1. **Unverified Email Spoof**: Write to `/users/uid1` with `email_verified: false` -> `PERMISSION_DENIED`.
2. **Cross-User Read (PII Isolation)**: `uid2` calls `get` on `/users/uid1` -> `PERMISSION_DENIED`.
3. **Cross-User List Scraping**: `uid2` calls `list` on `/users/uid1/vocab` -> `PERMISSION_DENIED`.
4. **Orphaned Subcollection Write (Master Gate)**: `uid1` creates `/users/uid1/vocab/v1` before `/users/uid1` exists -> `PERMISSION_DENIED`.
5. **Identity Spoofing on Create**: `uid1` creates `/users/uid1/vocab/v1` with `userId: "uid2"` -> `PERMISSION_DENIED`.
6. **Shadow / Ghost Field Injection**: `uid1` creates `/users/uid1/vocab/v1` with extra field `isAdmin: true` -> `PERMISSION_DENIED`.
7. **ID Poisoning Attack**: `uid1` writes to `/users/uid1/vocab/` with a 200-char or `$bad!id` document ID -> `PERMISSION_DENIED`.
8. **Client-Forged Timestamp**: `uid1` creates `/users/uid1/vocab/v1` with `createdAt` set to a past date instead of `request.time` -> `PERMISSION_DENIED`.
9. **Immutable Field Mutation**: `uid1` updates `/users/uid1/vocab/v1` changing `createdAt` or `userId` -> `PERMISSION_DENIED`.
10. **Value Poisoning on Allowed Key**: `uid1` updates `srsLevel` to `99` or `"hacked"` -> `PERMISSION_DENIED`.
11. **Unbounded Array Exhaustion**: `uid1` creates a `vocab` doc with 20 `collocations` items -> `PERMISSION_DENIED`.
12. **Terminal State Violation**: `uid1` attempts to update a `lessons` doc whose `existing().status == 'archived'` -> `PERMISSION_DENIED`.
