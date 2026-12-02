<?php

namespace Drupal\git_content\EventSubscriber;

use Drupal\Core\DefaultContent\PreExportEvent;
use Drupal\Core\Entity\ContentEntityTypeInterface;
use Symfony\Component\EventDispatcher\EventSubscriberInterface;

/**
 * Keeps the revision log out of the content files.
 *
 * The import writes one, and it would make every imported entity look changed.
 */
class RevisionLogSubscriber implements EventSubscriberInterface {

  /**
   * Marks the revision log field non-exportable.
   */
  public function preExport(PreExportEvent $event): void {
    $type = $event->entity->getEntityType();
    if ($type instanceof ContentEntityTypeInterface && $type->hasRevisionMetadataKey('revision_log_message')) {
      $event->setExportable($type->getRevisionMetadataKey('revision_log_message'), FALSE);
    }
  }

  /**
   * {@inheritdoc}
   */
  public static function getSubscribedEvents(): array {
    return [PreExportEvent::class => ['preExport', -1000]];
  }

}
