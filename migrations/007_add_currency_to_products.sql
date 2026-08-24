-- Migration 007: Add currency override column to products table
-- Allows manually setting a product's currency, overriding the value derived from its supplier.
-- Needed for products without a supplier, where currency previously defaulted incorrectly to 'somoni'.

ALTER TABLE `products`
  ADD COLUMN `currency` ENUM('yuan','dollar','somoni') NULL DEFAULT NULL
    COMMENT 'Ручное переопределение валюты товара; если не задано, валюта берётся у поставщика';
