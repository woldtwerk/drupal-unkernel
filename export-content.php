<?php
// Content as core default content, one YAML per entity: everything module git_content tracks, with the users it refers
// to (name and status only). Users 0 and 1 are referenced by ID and not exported.
$warnings = \Drupal::service('git_content.exporter')->exportAll(DRUPAL_ROOT . '/../content');
foreach ($warnings as $warning) echo "warning: $warning\n";
