<?php

namespace Drupal\cache_version\EventSubscriber;

use Drupal\Core\Database\Connection;
use Symfony\Component\EventDispatcher\EventSubscriberInterface;
use Symfony\Component\HttpKernel\Event\ResponseEvent;
use Symfony\Component\HttpKernel\KernelEvents;

/**
 * Sends the number of cache tag invalidations with every response.
 *
 * A backstop for the browser shell's page cache (web/proxy.mjs), which clears
 * itself when the number grows.
 */
class CacheVersionSubscriber implements EventSubscriberInterface {

  /**
   * Constructs the subscriber.
   */
  public function __construct(protected Connection $database) {}

  /**
   * Adds the X-Cache-Version header.
   */
  public function onResponse(ResponseEvent $event): void {
    if ($event->isMainRequest()) {
      // The sum of an empty table is NULL: 0.
      $version = (int) $this->database->query('SELECT SUM([invalidations]) FROM {cachetags}')->fetchField();
      $event->getResponse()->headers->set('X-Cache-Version', (string) $version);
    }
  }

  /**
   * {@inheritdoc}
   */
  public static function getSubscribedEvents(): array {
    // Late: after other subscribers had the chance to invalidate tags.
    return [KernelEvents::RESPONSE => ['onResponse', -1000]];
  }

}
