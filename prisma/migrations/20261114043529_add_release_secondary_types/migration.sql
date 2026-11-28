-- CreateTable
CREATE TABLE `music_release_secondary_types` (
    `release_id` CHAR(36) NOT NULL,
    `type` VARCHAR(50) NOT NULL,

    INDEX `music_release_secondary_types_type_idx`(`type`),
    PRIMARY KEY (`release_id`, `type`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `music_release_secondary_types` ADD CONSTRAINT `music_release_secondary_types_release_id_fkey` FOREIGN KEY (`release_id`) REFERENCES `music_releases`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
