<?php

namespace Drupal\git_content\Hook;

use Drupal\Core\Entity\EntityInterface;
use Drupal\Core\Hook\Attribute\Hook;
use Drupal\Core\KeyValueStore\KeyValueFactoryInterface;
use Drupal\file\FileInterface;
use Drupal\git_content\Exporter;

/**
 * Lists the content that changed, to export it when saving to git.
 *
 * Imports (syncing entities) count too: the import empties the list afterwards.
 */
class ChangeTrackingHooks {

  /**
   * Constructs the hooks.
   */
  public function __construct(protected KeyValueFactoryInterface $keyValue) {}

  /**
   * Records an inserted, updated or deleted entity.
   */
  #[Hook('entity_insert')]
  #[Hook('entity_update')]
  #[Hook('entity_delete')]
  public function track(EntityInterface $entity): void {
    if (!Exporter::isTracked($entity)) {
      return;
    }
    $changes = $this->keyValue->get(Exporter::CHANGES);
    $key = $entity->getEntityTypeId() . ':' . $entity->uuid();
    $change = [
      'type' => $entity->getEntityTypeId(),
      'uuid' => $entity->uuid(),
      // For the list of changes, when the entity is gone.
      'label' => (string) $entity->label(),
      'token' => bin2hex(random_bytes(8)),
    ];
    if ($entity instanceof FileInterface) {
      // Every name its binary had: git still holds the old ones.
      $names = $changes->get($key)['names'] ?? [];
      foreach (array_filter([$entity, $entity->getOriginal()]) as $file) {
        $names[] = Exporter::fileName($file);
      }
      $change['names'] = array_values(array_unique($names));
    }
    $changes->set($key, $change);
  }

}
