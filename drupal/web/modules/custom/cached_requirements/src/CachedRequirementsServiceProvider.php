<?php

namespace Drupal\cached_requirements;

use Drupal\Core\DependencyInjection\ContainerBuilder;
use Drupal\Core\DependencyInjection\ServiceProviderBase;
use Symfony\Component\DependencyInjection\Reference;

/**
 * Swaps in the caching system manager.
 */
class CachedRequirementsServiceProvider extends ServiceProviderBase {

  /**
   * {@inheritdoc}
   */
  public function alter(ContainerBuilder $container) {
    $container->getDefinition('system.manager')
      ->setClass(CachedSystemManager::class)
      ->addMethodCall('setCache', [new Reference('cache.default')]);
  }

}
