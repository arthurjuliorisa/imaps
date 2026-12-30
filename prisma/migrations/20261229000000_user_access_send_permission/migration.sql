-- Separate "Send to INSW" permission. Must be applied before the application is deployed.
ALTER TABLE "user_access_menus" ADD COLUMN "can_send" BOOLEAN NOT NULL DEFAULT false;

-- Keep today's effective access: whoever can send now can still send after deployment.
-- Administrators then remove SEND per user in Settings > Access Menu.
UPDATE "user_access_menus" access SET "can_send" = true
FROM "menus" menu
WHERE menu.id = access.menu_id AND (
  (menu.menu_path = '/customs/capital-goods-transactions' AND access.can_view AND access.can_create AND access.can_edit)
  OR (menu.menu_path = '/insw/logs' AND access.can_edit)
  -- Scrap Send had no permission check: every user who can open the page could send.
  OR (menu.menu_path = '/customs/scrap-transactions' AND access.can_view)
);
