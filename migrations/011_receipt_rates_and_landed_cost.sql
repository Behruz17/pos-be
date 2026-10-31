-- Migration 011: Exchange rates and delivery-inclusive cost on stock receipts
-- Both rates are entered by the user in the receipt form:
-- rate_to_usd     — 1 $ = X of the supplier's currency (yuan 6.5, dollar = 1); price ÷ rate = $
-- usd_to_somoni   — 1 $ = X somoni (9.3); $ × rate = somoni
-- landed_cost     — purchase cost in somoni including the delivery share (рохкиро %)
-- Selling price = landed_cost × (1 + markup %), rounded to whole somoni.
-- Delivery cost (рохкиро, always USD) stays in delivery_operations.sum as before.
-- Only adds nullable columns; existing rows are untouched.

ALTER TABLE `stock_receipts`
  ADD COLUMN `rate_to_usd` DECIMAL(12,4) NULL DEFAULT NULL COMMENT 'Курс: 1 $ = X валюты поставщика',
  ADD COLUMN `usd_to_somoni` DECIMAL(12,4) NULL DEFAULT NULL COMMENT 'Курс: 1 $ = X сомони';

ALTER TABLE `stock_receipt_items`
  ADD COLUMN `landed_cost` DECIMAL(10,2) NULL DEFAULT NULL COMMENT 'Себестоимость с доставкой, в сомони';
