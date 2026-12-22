# RegiBase HTTP API

RegiBase's own web interface talks to the server through a JSON API, and the same API can be used by scripts and other programs to create, read, update and delete collections and records.

> **Status: preview.** This API works today (RegiBase 0.25), but it is not yet a versioned, stable public API. Paths and fields may still change before it is published formally. Feedback on what you need is welcome in the GitHub issues.

## Authentication

- Use HTTP Basic authentication with your Nextcloud user name and an **app password** (Personal settings → Security → Devices & sessions → Create new app password).
- Send the header `OCS-APIRequest: true` with every request. Without it Nextcloud refuses the request (`412`).
- Send `Content-Type: application/json` when the request has a body.

All paths below start with `https://<your-nextcloud>/apps/regibase/api` (or `/index.php/apps/regibase/api` if your server does not use pretty URLs).

```sh
B=https://cloud.example.com/apps/regibase/api
AUTH='alice:xxxxx-xxxxx-xxxxx-xxxxx-xxxxx'
curl -u "$AUTH" -H 'OCS-APIRequest: true' "$B/collections"
```

Every request acts as that user: it sees the user's own collections and the ones shared with them, with the same permissions as in the web interface.

## Collections

| Method and path | What it does |
|---|---|
| `GET /collections` | List the collections (owned and shared with you) |
| `GET /collections/{id}` | One collection, with its fields |
| `POST /collections` | Create a collection (`201`) |
| `PATCH /collections/{id}` | Change a collection's settings (name, icon, color, description …) |
| `PUT /collections/{id}/fields` | Replace the field list: `{"fields": [ … ]}` |
| `DELETE /collections/{id}` | Delete a collection and its records |

Create a collection with its fields:

```sh
curl -u "$AUTH" -H 'OCS-APIRequest: true' -H 'Content-Type: application/json' -X POST "$B/collections" -d '{
  "name": "Books", "icon": "📚",
  "fields": [
    {"key": "title",  "label": "Title",  "type": "text", "is_title": true, "required": true},
    {"key": "author", "label": "Author", "type": "text"},
    {"key": "year",   "label": "Year",   "type": "number"}
  ]}'
```

The answer is the new collection, with `id` and `fields`. A field has a `key` (used in the records' data), a `label` (shown to people) and a `type`. Common types: `text`, `textarea`, `number`, `date`, `datetime`, `select`, `email`, `url`, `tel`, `password`. A collection can also be made from a built-in template with `"template_key"` instead of `"fields"`.

## Records

| Method and path | What it does |
|---|---|
| `GET /collections/{id}/records` | List the records of a collection |
| `GET /collections/{id}/records?q=word` | Only the records that contain `word` |
| `POST /collections/{id}/records` | Create a record: `{"data": { … }}` (`201`) |
| `GET /records/{id}` | One record |
| `PUT /records/{id}` | Replace a record's data: `{"data": { … }}` |
| `DELETE /records/{id}` | Delete one record |
| `POST /records/delete` | Delete several: `{"ids": [1, 2, 3]}` |

A record looks like this. `data` holds the values, by field key:

```json
{"id": 232, "collection_id": 93,
 "data": {"title": "Dune", "author": "Frank Herbert", "year": 1965},
 "title": "Dune", "created_at": "2026-12-05T15:19:18Z", "updated_at": "2026-12-05T15:19:18.758Z"}
```

```sh
# create
curl -u "$AUTH" -H 'OCS-APIRequest: true' -H 'Content-Type: application/json' \
  -X POST "$B/collections/93/records" -d '{"data": {"title": "Dune", "author": "Frank Herbert", "year": 1965}}'
# search
curl -u "$AUTH" -H 'OCS-APIRequest: true' "$B/collections/93/records?q=Herbert"
```

### Updating a record

**`PUT` replaces the whole `data`.** A field you leave out is removed from the record. To change one value, read the record, change the value, and send all of `data` back:

```sh
curl -u "$AUTH" -H 'OCS-APIRequest: true' -H 'Content-Type: application/json' \
  -X PUT "$B/records/232" -d '{"data": {"title": "Dune", "author": "Frank Herbert", "year": 1966}}'
```

Optional keys in the same body:

- `"_base": "<updated_at you read>"` — write only if nobody saved the record since you read it. Otherwise nothing is written and the answer is `409` with `"code": "conflict"`.
- `"_key": "<key_id>"` — the name of the key you encrypted the secret values with (see below). If the collection uses another key by now, nothing is written and the answer is `409` with `"code": "key_changed"`.
- `"_manualVersion": true` — keep the record as it was before this write as a numbered version (when the collection keeps versions), so it can be restored in the web interface. `GET /records/{id}/versions` lists them.

## Errors

| Status | Meaning |
|---|---|
| `400` | The request is not valid (the answer's `error` says why) |
| `403` | You may not do this (for example a read-only share, or a locked shared collection: `"code": "locked"`) |
| `404` | No such collection or record, or not visible to you |
| `409` | `"code": "conflict"`: `_base` did not match, somebody saved in the meantime. `"code": "key_changed"`: the encryption key was changed, read the settings and the collection again. `"code": "secrets_left"`: a move would lose secret values (`values` says how many), send `"dropSecrets": true` to move anyway |
| `412` | The `OCS-APIRequest: true` header is missing |

## Encrypted (secret) fields

A field marked secret is encrypted **in the browser** with the user's RegiBase master key before it is sent, so the server never has the plain value. Through the API you get and must send the encrypted form (`rbenc1:<iv>:<ciphertext>`).

To read or write those values yourself, derive the key and encrypt the same way: PBKDF2-SHA256 over the master key, with the salt and iteration count from `GET /settings` (`enc_salt`, `enc_kdf_iter`), then AES-256-GCM. The small command-line tool [`tools/ai/rb.mjs`](../tools/ai/rb.mjs) (Node 18 or later) does exactly this and can serve as a working example. Fields that are not secret are plain JSON values.

Every key has a name. A collection's `key_id` names the key its secret values are under: the master key (the same name as `enc_key_id` in `GET /settings`), or, for a collection with a key of its own (`key_wrap`), that key. Send the name as `_key` with every write that has secret values. Without it a value is stored as it is, and one made with an old key could never be opened again.
