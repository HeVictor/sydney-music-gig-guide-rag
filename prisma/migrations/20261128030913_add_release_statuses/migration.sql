-- CreateTable
CREATE TABLE `music_release_statuses` (
    `release_id` CHAR(36) NOT NULL,
    `status` VARCHAR(30) NOT NULL,

    INDEX `music_release_statuses_status_idx`(`status`),
    PRIMARY KEY (`release_id`, `status`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `music_release_statuses` ADD CONSTRAINT `music_release_statuses_release_id_fkey` FOREIGN KEY (`release_id`) REFERENCES `music_releases`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
