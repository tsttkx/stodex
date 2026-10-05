-- Repair databases that already applied the original period-key migrations.
ALTER TABLE `geo_stat`
  DROP INDEX `uniq_country_period`,
  DROP INDEX `idx_country_map_tokens`,
  DROP INDEX `idx_country_rank`,
  DROP INDEX `idx_country`,
  DROP INDEX `idx_continent`,
  DROP INDEX `idx_country_model`,
  ADD UNIQUE INDEX `uniq_country_period` (`grain`,`period_key`,`dataset`,`tier`,`client`,`source`,`provider`,`model`,`country`),
  ADD INDEX `idx_country_map_tokens` (`grain`,`period_key`,`dataset`,`tier`,`total_tokens`),
  ADD INDEX `idx_country_rank` (`grain`,`period_key`,`dataset`,`tier`,`rank_by_tokens`),
  ADD INDEX `idx_country` (`country`,`grain`,`period_key`),
  ADD INDEX `idx_continent` (`continent`,`grain`,`period_key`),
  ADD INDEX `idx_country_model` (`model`,`country`,`grain`,`period_key`);--> statement-breakpoint
ALTER TABLE `model_stat`
  DROP INDEX `uniq_model_period`,
  DROP INDEX `idx_leaderboard_tokens`,
  DROP INDEX `idx_model`,
  ADD UNIQUE INDEX `uniq_model_period` (`grain`,`period_key`,`dataset`,`tier`,`client`,`source`,`provider`,`model`),
  ADD INDEX `idx_leaderboard_tokens` (`grain`,`period_key`,`dataset`,`tier`,`total_tokens`),
  ADD INDEX `idx_model` (`model`,`grain`,`period_key`);--> statement-breakpoint
ALTER TABLE `provider_stat`
  DROP INDEX `uniq_provider_period`,
  DROP INDEX `idx_provider_leaderboard_tokens`,
  DROP INDEX `idx_provider_market_share`,
  DROP INDEX `idx_provider_rank`,
  DROP INDEX `idx_provider`,
  ADD UNIQUE INDEX `uniq_provider_period` (`grain`,`period_key`,`dataset`,`tier`,`client`,`source`,`provider`),
  ADD INDEX `idx_provider_leaderboard_tokens` (`grain`,`period_key`,`dataset`,`tier`,`total_tokens`),
  ADD INDEX `idx_provider_market_share` (`grain`,`period_key`,`dataset`,`tier`,`market_share_tokens`),
  ADD INDEX `idx_provider_rank` (`grain`,`period_key`,`dataset`,`tier`,`rank_by_tokens`),
  ADD INDEX `idx_provider` (`provider`,`grain`,`period_key`);
