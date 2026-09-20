-- Migration 009: Stop history from being wiped by cascading deletes
-- Since migration 008 the API only soft-deletes (status = 0), but the database itself still cascaded:
-- a physical DELETE of a user, product, warehouse, store or retail debtor (phpMyAdmin, old server code,
-- a future endpoint) silently removed all their sales, returns, receipts and stock history.
-- This migration turns those ON DELETE CASCADE rules into RESTRICT, so MySQL refuses such a delete
-- while dependent rows exist. Nothing is deleted or modified by this migration.
--
-- Deliberately kept as CASCADE (a document and its own lines, sessions):
--   sale_items.sale_id, return_items.return_id, stock_receipt_items.receipt_id,
--   reseller_operation_items.operation_id, tokens.user_id
--
-- MySQL cannot drop and re-add a foreign key under the same name in one ALTER (ER_FK_DUP_NAME),
-- so each re-created key gets a new name (fk_<table>_<column>). One ALTER per table keeps the swap atomic.
-- Run after migration 008 and after a backup. Runs in seconds on the current table sizes.

ALTER TABLE `delivery_drivers`
  DROP FOREIGN KEY `fk_delivery_drivers_warehouse`,
  ADD CONSTRAINT `fk_delivery_drivers_warehouse_id` FOREIGN KEY (`warehouse_id`) REFERENCES `warehouses` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `expenses`
  DROP FOREIGN KEY `fk_expenses_store`,
  ADD CONSTRAINT `fk_expenses_store_id` FOREIGN KEY (`store_id`) REFERENCES `stores` (`id`) ON DELETE RESTRICT;

ALTER TABLE `retail_operations`
  DROP FOREIGN KEY `retail_operations_ibfk_1`,
  ADD CONSTRAINT `fk_retail_operations_retail_debtor_id` FOREIGN KEY (`retail_debtor_id`) REFERENCES `retail_debtors` (`id`) ON DELETE RESTRICT;

ALTER TABLE `return_items`
  DROP FOREIGN KEY `return_items_ibfk_2`,
  ADD CONSTRAINT `fk_return_items_product_id` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE RESTRICT;

ALTER TABLE `returns`
  DROP FOREIGN KEY `returns_ibfk_2`,
  ADD CONSTRAINT `fk_returns_created_by` FOREIGN KEY (`created_by`) REFERENCES `users` (`id`) ON DELETE RESTRICT;

ALTER TABLE `sale_items`
  DROP FOREIGN KEY `sale_items_ibfk_2`,
  ADD CONSTRAINT `fk_sale_items_product_id` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE RESTRICT;

ALTER TABLE `sales`
  DROP FOREIGN KEY `sales_ibfk_2`,
  ADD CONSTRAINT `fk_sales_created_by` FOREIGN KEY (`created_by`) REFERENCES `users` (`id`) ON DELETE RESTRICT;

ALTER TABLE `stock_changes`
  DROP FOREIGN KEY `stock_changes_ibfk_1`,
  ADD CONSTRAINT `fk_stock_changes_warehouse_id` FOREIGN KEY (`warehouse_id`) REFERENCES `warehouses` (`id`) ON DELETE RESTRICT,
  DROP FOREIGN KEY `stock_changes_ibfk_2`,
  ADD CONSTRAINT `fk_stock_changes_product_id` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE RESTRICT,
  DROP FOREIGN KEY `stock_changes_ibfk_3`,
  ADD CONSTRAINT `fk_stock_changes_user_id` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT;

ALTER TABLE `stock_receipt_items`
  DROP FOREIGN KEY `stock_receipt_items_ibfk_2`,
  ADD CONSTRAINT `fk_stock_receipt_items_product_id` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE RESTRICT;

ALTER TABLE `stock_receipts`
  DROP FOREIGN KEY `stock_receipts_ibfk_1`,
  ADD CONSTRAINT `fk_stock_receipts_warehouse_id` FOREIGN KEY (`warehouse_id`) REFERENCES `warehouses` (`id`) ON DELETE RESTRICT,
  DROP FOREIGN KEY `stock_receipts_ibfk_2`,
  ADD CONSTRAINT `fk_stock_receipts_created_by` FOREIGN KEY (`created_by`) REFERENCES `users` (`id`) ON DELETE RESTRICT;

ALTER TABLE `warehouse_stock`
  DROP FOREIGN KEY `warehouse_stock_ibfk_1`,
  ADD CONSTRAINT `fk_warehouse_stock_warehouse_id` FOREIGN KEY (`warehouse_id`) REFERENCES `warehouses` (`id`) ON DELETE RESTRICT,
  DROP FOREIGN KEY `warehouse_stock_ibfk_2`,
  ADD CONSTRAINT `fk_warehouse_stock_product_id` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE RESTRICT;

-- ROLLBACK (restores the previous CASCADE behaviour, original key names):
--
-- ALTER TABLE `delivery_drivers`
--   DROP FOREIGN KEY `fk_delivery_drivers_warehouse_id`,
--   ADD CONSTRAINT `fk_delivery_drivers_warehouse` FOREIGN KEY (`warehouse_id`) REFERENCES `warehouses` (`id`) ON DELETE CASCADE ON UPDATE CASCADE;
--
-- ALTER TABLE `expenses`
--   DROP FOREIGN KEY `fk_expenses_store_id`,
--   ADD CONSTRAINT `fk_expenses_store` FOREIGN KEY (`store_id`) REFERENCES `stores` (`id`) ON DELETE CASCADE;
--
-- ALTER TABLE `retail_operations`
--   DROP FOREIGN KEY `fk_retail_operations_retail_debtor_id`,
--   ADD CONSTRAINT `retail_operations_ibfk_1` FOREIGN KEY (`retail_debtor_id`) REFERENCES `retail_debtors` (`id`) ON DELETE CASCADE;
--
-- ALTER TABLE `return_items`
--   DROP FOREIGN KEY `fk_return_items_product_id`,
--   ADD CONSTRAINT `return_items_ibfk_2` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE CASCADE;
--
-- ALTER TABLE `returns`
--   DROP FOREIGN KEY `fk_returns_created_by`,
--   ADD CONSTRAINT `returns_ibfk_2` FOREIGN KEY (`created_by`) REFERENCES `users` (`id`) ON DELETE CASCADE;
--
-- ALTER TABLE `sale_items`
--   DROP FOREIGN KEY `fk_sale_items_product_id`,
--   ADD CONSTRAINT `sale_items_ibfk_2` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE CASCADE;
--
-- ALTER TABLE `sales`
--   DROP FOREIGN KEY `fk_sales_created_by`,
--   ADD CONSTRAINT `sales_ibfk_2` FOREIGN KEY (`created_by`) REFERENCES `users` (`id`) ON DELETE CASCADE;
--
-- ALTER TABLE `stock_changes`
--   DROP FOREIGN KEY `fk_stock_changes_warehouse_id`,
--   ADD CONSTRAINT `stock_changes_ibfk_1` FOREIGN KEY (`warehouse_id`) REFERENCES `warehouses` (`id`) ON DELETE CASCADE,
--   DROP FOREIGN KEY `fk_stock_changes_product_id`,
--   ADD CONSTRAINT `stock_changes_ibfk_2` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE CASCADE,
--   DROP FOREIGN KEY `fk_stock_changes_user_id`,
--   ADD CONSTRAINT `stock_changes_ibfk_3` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE;
--
-- ALTER TABLE `stock_receipt_items`
--   DROP FOREIGN KEY `fk_stock_receipt_items_product_id`,
--   ADD CONSTRAINT `stock_receipt_items_ibfk_2` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE CASCADE;
--
-- ALTER TABLE `stock_receipts`
--   DROP FOREIGN KEY `fk_stock_receipts_warehouse_id`,
--   ADD CONSTRAINT `stock_receipts_ibfk_1` FOREIGN KEY (`warehouse_id`) REFERENCES `warehouses` (`id`) ON DELETE CASCADE,
--   DROP FOREIGN KEY `fk_stock_receipts_created_by`,
--   ADD CONSTRAINT `stock_receipts_ibfk_2` FOREIGN KEY (`created_by`) REFERENCES `users` (`id`) ON DELETE CASCADE;
--
-- ALTER TABLE `warehouse_stock`
--   DROP FOREIGN KEY `fk_warehouse_stock_warehouse_id`,
--   ADD CONSTRAINT `warehouse_stock_ibfk_1` FOREIGN KEY (`warehouse_id`) REFERENCES `warehouses` (`id`) ON DELETE CASCADE,
--   DROP FOREIGN KEY `fk_warehouse_stock_product_id`,
--   ADD CONSTRAINT `warehouse_stock_ibfk_2` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE CASCADE;
--
