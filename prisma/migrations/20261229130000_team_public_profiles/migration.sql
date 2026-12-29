-- Team public profiles: public job title, site visibility toggle and uploaded photo
ALTER TABLE "User"
  ADD COLUMN "siteTitle" TEXT,
  ADD COLUMN "showOnSite" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "photoData" TEXT;

-- Keep existing internal users visible on the public About page.
UPDATE "User" SET "showOnSite" = true WHERE "role" <> 'CLIENT';
