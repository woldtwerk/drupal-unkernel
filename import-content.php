<?php
// Import content/ into a fresh install.
use Drupal\Core\DefaultContent\Existing;
use Drupal\Core\DefaultContent\Finder;
use Drupal\Core\DefaultContent\Importer;
$dir = DRUPAL_ROOT . '/../content';
$importer = \Drupal::service(Importer::class);
// One transaction, committed here: left to the end of the script, core fails with a TypeError at shutdown.
$transaction = \Drupal::database()->startTransaction();
// Users first, or their files become the admin's. Files and crops next, or Focal Point adds crops of its own.
foreach (['/user', '/file', '/crop', ''] as $part) $importer->importContent(new Finder($dir . $part), Existing::Skip);
unset($transaction);
// What was imported is what git holds: nothing to save.
\Drupal::service('git_content.exporter')->setBaseline($dir);
echo 'imported: ', count((new Finder($dir))->data), "\n";
