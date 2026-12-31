ALTER TABLE `download_uploads` ADD `upload_route` text DEFAULT 'direct' NOT NULL
  CONSTRAINT "download_uploads_route_check" CHECK("upload_route" IN ('direct', 'airtrove', 'wnam', 'enam', 'weur', 'eeur', 'apac', 'apac-ne', 'apac-se', 'oc'));
