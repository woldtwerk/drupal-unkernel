<?php

namespace Drupal\cached_requirements;

use Drupal\Core\Cache\Cache;
use Drupal\Core\Cache\CacheBackendInterface;
use Drupal\Core\Extension\Requirement\RequirementSeverity;
use Drupal\system\SystemManager;

/**
 * Remembers whether the last requirements run found errors.
 *
 * The run behind checkRequirements() takes seconds. Its result is kept until
 * modules, entity types or fields change; listing the requirements (the status
 * report) always runs them and refreshes it.
 */
class CachedSystemManager extends SystemManager {

  private const CID = 'cached_requirements:has_errors';

  /**
   * The cache backend.
   */
  protected CacheBackendInterface $cache;

  /**
   * Sets the cache backend.
   */
  public function setCache(CacheBackendInterface $cache): void {
    $this->cache = $cache;
  }

  /**
   * {@inheritdoc}
   */
  public function checkRequirements() {
    $cached = $this->cache->get(self::CID);
    return $cached ? $cached->data : parent::checkRequirements();
  }

  /**
   * {@inheritdoc}
   */
  public function listRequirements() {
    $requirements = parent::listRequirements();
    $has_errors = RequirementSeverity::maxSeverityFromRequirements($requirements) === RequirementSeverity::Error;
    $this->cache->set(self::CID, $has_errors, Cache::PERMANENT, ['config:core.extension', 'entity_types', 'entity_field_info']);
    return $requirements;
  }

}
