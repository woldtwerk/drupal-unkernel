<?php
// Content as core default content, one YAML per entity: pages, nodes, menu links, files and crops, with what they
// reference. Users 0 and 1 are referenced by ID and not exported. Drupal generates the media icons itself.
use Drupal\Core\DefaultContent\Exporter;
use Drupal\Core\Entity\ContentEntityInterface;
$dir = DRUPAL_ROOT . '/../content';
\Drupal::service('file_system')->deleteRecursive($dir);
$exporter = \Drupal::service(Exporter::class);
foreach (['canvas_page', 'node', 'menu_link_content', 'file', 'crop'] as $type) {
  foreach (\Drupal::entityTypeManager()->getStorage($type)->loadMultiple() as $entity) {
    $uri = match ($type) { 'file' => $entity->getFileUri(), 'crop' => $entity->get('uri')->value, default => '' };
    if (!str_starts_with($uri, 'public://media-icons/')) $exporter->exportWithDependencies($entity, $dir);
  }
}
$users = \Drupal::entityTypeManager()->getStorage('user')->getQuery()->accessCheck(FALSE)->condition('uid', 1, '>')->execute();
if (is_dir("$dir/user") || $users) echo 'warning: ', count($users), " users beyond the admin; check content/user before committing\n";
