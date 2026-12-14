-- SuperFish v2.9 Control DB — room message image attachments (v9 -> v10).
--
-- 「项目推进小组」聊天输入框支持图片发送（粘贴 / 拖拽 / 选图）。附件以 JSON 数组整体存
-- `attachments_json`，元素形如：
--   { "id": "...", "name": "photo.png", "mime": "image/png", "size": 12345, "dataUrl": "data:image/png;base64,..." }
-- 默认 '[]' 且 CHECK json_valid，保证历史行与无附件消息读到空数组。
--
-- IDEMPOTENT & NON-DESTRUCTIVE: 仅 ADD COLUMN（NOT NULL DEFAULT '[]'），不重建表、不改写既有行。

ALTER TABLE sf_room_messages ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(attachments_json));
