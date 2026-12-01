<?php

namespace Drupal\git_content\EventSubscriber;

use Drupal\Core\DefaultContent\PreExportEvent;
use Drupal\user\UserInterface;
use Symfony\Component\EventDispatcher\EventSubscriberInterface;

/**
 * Exports accounts with their name and status only: git may be public.
 */
class UserExportSubscriber implements EventSubscriberInterface {

  /**
   * Allows the name and status of a user, and no other field.
   */
  public function preExport(PreExportEvent $event): void {
    if ($event->entity instanceof UserInterface) {
      foreach (array_keys($event->entity->getFieldDefinitions()) as $name) {
        $event->setExportable($name, in_array($name, ['name', 'status'], TRUE));
      }
    }
  }

  /**
   * {@inheritdoc}
   */
  public static function getSubscribedEvents(): array {
    // Late: no other subscriber may allow a field again.
    return [PreExportEvent::class => ['preExport', -1000]];
  }

}
