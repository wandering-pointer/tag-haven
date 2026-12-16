-- CreateTable
CREATE TABLE "project_index" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "format_version" INTEGER NOT NULL,
    "manifest_revision" INTEGER NOT NULL,
    "index_generation" INTEGER NOT NULL DEFAULT 1,
    "manifest_updated_at" DATETIME NOT NULL,
    "create_time" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "update_time" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "space" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "project_id" TEXT NOT NULL,
    "directory_key" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "parent_key" TEXT,
    "display_name" TEXT NOT NULL,
    "create_time" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "update_time" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "file_index" (
    "id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "relative_path" TEXT NOT NULL,
    "path_key" TEXT NOT NULL,
    "directory_key" TEXT NOT NULL,
    "file_name" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "business_updated_at" DATETIME NOT NULL,
    "size_bytes" BIGINT,
    "modified_at" DATETIME,
    "present" BOOLEAN NOT NULL DEFAULT true,
    "source_title" TEXT,
    "capture_id" TEXT,
    "create_time" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "update_time" DATETIME NOT NULL,

    PRIMARY KEY ("project_id", "id")
);

-- CreateTable
CREATE TABLE "tag_index" (
    "id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "name_key" TEXT NOT NULL,
    "create_time" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "update_time" DATETIME NOT NULL,

    PRIMARY KEY ("project_id", "id")
);

-- CreateTable
CREATE TABLE "file_tag" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "project_id" TEXT NOT NULL,
    "file_id" TEXT NOT NULL,
    "tag_id" TEXT NOT NULL,
    "create_time" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "update_time" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "tag_group" (
    "id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "name_key" TEXT NOT NULL,
    "group_order" INTEGER NOT NULL,
    "create_time" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "update_time" DATETIME NOT NULL,

    PRIMARY KEY ("project_id", "id")
);

-- CreateTable
CREATE TABLE "group_member" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "project_id" TEXT NOT NULL,
    "group_id" TEXT NOT NULL,
    "tag_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "create_time" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "update_time" DATETIME NOT NULL
);

-- CreateIndex
CREATE INDEX "space_project_parent_key" ON "space"("project_id", "parent_key");

-- CreateIndex
CREATE UNIQUE INDEX "space_project_directory_key" ON "space"("project_id", "directory_key");

-- CreateIndex
CREATE INDEX "file_project_directory_updated_id" ON "file_index"("project_id", "directory_key", "business_updated_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "file_project_path_key" ON "file_index"("project_id", "path_key");

-- CreateIndex
CREATE UNIQUE INDEX "file_project_capture_key" ON "file_index"("project_id", "capture_id");

-- CreateIndex
CREATE UNIQUE INDEX "tag_project_name_key" ON "tag_index"("project_id", "name_key");

-- CreateIndex
CREATE INDEX "file_tag_project_tag_file" ON "file_tag"("project_id", "tag_id", "file_id");

-- CreateIndex
CREATE UNIQUE INDEX "file_tag_project_file_tag" ON "file_tag"("project_id", "file_id", "tag_id");

-- CreateIndex
CREATE INDEX "tag_group_project_order" ON "tag_group"("project_id", "group_order");

-- CreateIndex
CREATE UNIQUE INDEX "tag_group_project_name_key" ON "tag_group"("project_id", "name_key");

-- CreateIndex
CREATE INDEX "group_member_project_tag" ON "group_member"("project_id", "tag_id");

-- CreateIndex
CREATE UNIQUE INDEX "group_member_project_group_tag" ON "group_member"("project_id", "group_id", "tag_id");

-- CreateIndex
CREATE UNIQUE INDEX "group_member_project_group_position" ON "group_member"("project_id", "group_id", "position");
