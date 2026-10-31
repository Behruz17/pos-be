-- Migration 010: Allow fractional quantities (e.g. 0.5 pcs) in sales, returns and stock
-- Quantity columns change from INT to DECIMAL(12,3) — up to 3 digits after the point.
-- Existing whole numbers are kept as is (5 -> 5.000). Nothing is deleted.
-- The backend (db.js typeCast) returns these columns as numbers, so the API shape does not change.
-- Run after a backup.

ALTER TABLE `warehouse_stock`
  MODIFY COLUMN `total_pieces` DECIMAL(12,3) NOT NULL DEFAULT '0';

ALTER TABLE `stock_changes`
  MODIFY COLUMN `old_total_pieces` DECIMAL(12,3) NOT NULL DEFAULT '0',
  MODIFY COLUMN `new_total_pieces` DECIMAL(12,3) NOT NULL DEFAULT '0';

ALTER TABLE `sale_items`
  MODIFY COLUMN `quantity` DECIMAL(12,3) NOT NULL;

ALTER TABLE `return_items`
  MODIFY COLUMN `quantity` DECIMAL(12,3) NOT NULL;
