-- Migration 008: Soft delete (status 1 = active, 0 = deleted) for users, products, customers, expenses
-- Instead of DELETE (which cascades through foreign keys and wipes history), the API now sets status = 0
-- and list endpoints return only status = 1. Warehouses reuse the existing `is_active` column.
--
-- Safe to run before deploying the new server code: old code ignores the new column and
-- every existing row gets status = 1 automatically.
-- Take a backup (mysqldump) before running.

ALTER TABLE `users`
  ADD COLUMN `status` TINYINT(1) NOT NULL DEFAULT 1
    COMMENT '1 = активен, 0 = удалён (мягкое удаление)';

ALTER TABLE `products`
  ADD COLUMN `status` TINYINT(1) NOT NULL DEFAULT 1
    COMMENT '1 = активен, 0 = удалён (мягкое удаление)';

ALTER TABLE `customers`
  ADD COLUMN `status` TINYINT(1) NOT NULL DEFAULT 1
    COMMENT '1 = активен, 0 = удалён (мягкое удаление)';

ALTER TABLE `expenses`
  ADD COLUMN `status` TINYINT(1) NOT NULL DEFAULT 1
    COMMENT '1 = активен, 0 = удалён (мягкое удаление)';

-- warehouses.is_active is nullable (DEFAULT 1); make sure no row is hidden by the `is_active = 1` filter
UPDATE `warehouses` SET `is_active` = 1 WHERE `is_active` IS NULL;
