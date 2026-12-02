<?php

namespace Drupal\git_content;

use Drupal\Component\Serialization\Yaml;
use Drupal\Core\Database\Connection;
use Drupal\Core\DefaultContent\AdminAccountSwitcher;
use Drupal\Core\DefaultContent\Exporter as CoreExporter;
use Drupal\Core\DefaultContent\Existing;
use Drupal\Core\DefaultContent\Finder;
use Drupal\Core\DefaultContent\Importer;
use Drupal\Core\Entity\ContentEntityInterface;
use Drupal\Core\Entity\ContentEntityTypeInterface;
use Drupal\Core\Entity\EntityRepositoryInterface;
use Drupal\Core\Entity\EntityTypeManagerInterface;
use Drupal\Core\File\FileExists;
use Drupal\Core\File\FileSystemInterface;
use Drupal\Core\KeyValueStore\KeyValueFactoryInterface;
use Drupal\file\FileInterface;
use Drupal\user\UserInterface;

/**
 * Imports the content a deploy published beside the shell.
 *
 * Paths are relative to drupal/content, as the export writes them.
 */
class Sync {

  /**
   * Key-value collection of what the site has published, as this browser has it.
   */
  const PUBLISHED = 'git_content.published';

  /**
   * Key-value collection of this browser's saves the site hasn't published yet.
   */
  const PENDING = 'git_content.pending';

  /**
   * Deletion order: what other entities and files depend on goes last.
   */
  const DELETE_ORDER = [
    'crop', 'canvas_page', 'node', 'media', 'menu_link_content', 'taxonomy_term', 'redirect', 'file',
  ];

  /**
   * Constructs the sync.
   */
  public function __construct(
    protected CoreExporter $exporter,
    protected Importer $importer,
    protected AdminAccountSwitcher $accountSwitcher,
    protected EntityTypeManagerInterface $entityTypeManager,
    protected EntityRepositoryInterface $entityRepository,
    protected KeyValueFactoryInterface $keyValue,
    protected FileSystemInterface $fileSystem,
    protected Connection $database,
  ) {}

  /**
   * Imports what differs from the published map.
   *
   * @param array<string, string> $published
   *   The paths in git and their blob SHAs.
   * @param array<string, string> $files
   *   The bytes of every path added or changed, by path.
   *
   * @return array
   *   The counts and warnings.
   */
  public function sync(array $published, array $files): array {
    $store = $this->keyValue->get(self::PUBLISHED);
    $stored = $store->getAll();
    $pending = $this->keyValue->get(self::PENDING);
    $pendingPaths = $pending->getAll();
    $changes = $this->keyValue->get(Exporter::CHANGES);
    $snapshot = $changes->getAll();

    $base = $this->keyValue->get(Exporter::BASE);
    $basePaths = $base->getAll();
    $failed = [];
    $counts = ['created' => 0, 'updated' => 0, 'deleted' => 0, 'failed' => 0];
    $warnings = [];

    // Paths whose SHA differs from what this browser has taken over, minus the
    // ones where this browser's own save has arrived or is newer than the site.
    $changed = [];
    foreach (array_unique([...array_keys($published), ...array_keys($stored)]) as $path) {
      $new = $published[$path] ?? NULL;
      if ($new === ($stored[$path] ?? NULL)) {
        continue;
      }
      // The browser's save is what git holds: nothing to import.
      if ($new === ($basePaths[$path] ?? NULL)) {
        $pending->delete($path);
        continue;
      }
      // An older save of this browser arrived after a newer one: keep ours.
      if (in_array($new, (array) ($pendingPaths[$path] ?? []), TRUE)) {
        continue;
      }
      $changed[] = $path;
    }

    $this->accountSwitcher->switchToAdministrator();
    // Left at the end of the script, core's delete() fails with a TypeError at shutdown.
    $transaction = $this->database->startTransaction();
    try {
      $deleted = array_filter($changed, fn ($path) => !isset($published[$path]));
      $upserts = array_filter($changed, fn ($path) => isset($published[$path]));

      // Deletions first: what others depend on goes last.
      $deletions = array_values($deleted);
      usort($deletions, fn ($a, $b) => $this->deleteRank($a) <=> $this->deleteRank($b));
      foreach ($deletions as $path) {
        try {
          $this->delete($path);
          $base->delete($path);
          $pending->delete($path);
          $counts['deleted']++;
        }
        catch (\Throwable $e) {
          $failed[$path] = TRUE;
          $warnings[] = "Could not delete $path: {$e->getMessage()}";
        }
      }

      $toImport = array_values(array_filter($upserts, $this->isYaml(...)));
      [$order, $decoded, $temp] = $this->prepare($toImport, $files, $failed, $warnings);
      $createdFiles = [];
      $won = [];

      $toImport = array_values(array_filter($toImport, fn ($path) => !isset($failed[$path])));
      foreach ($this->sortImports($toImport, $decoded, $order) as $path) {
        $data = $decoded[$path];
        $uuid = $data['_meta']['uuid'];
        $type = $data['_meta']['entity_type'];
        try {
          $entity = $this->entityRepository->loadEntityByUuid($type, $uuid);
          if ($entity) {
            $this->update($entity, $data);
            $counts['updated']++;
          }
          else {
            $entity = $this->create($data, $path, $files, $temp);
            $counts['created']++;
            if ($entity instanceof FileInterface) {
              $createdFiles[$uuid] = $entity->getFilename();
            }
          }
          $won["$type:$uuid"] = TRUE;
          if ($entity instanceof FileInterface) {
            $won["file:{$entity->uuid()}"] = TRUE;
          }
          $base->set($path, $published[$path]);
          $pending->delete($path);
        }
        catch (\Throwable $e) {
          $failed[$path] = TRUE;
          $warnings[] = "Could not import $path: {$e->getMessage()}";
        }
      }

      // Binaries of existing file entities: core copies only those of new ones.
      foreach (array_values(array_filter($upserts, fn ($path) => $this->isBinary($path))) as $path) {
        if (isset($failed[$path])) {
          continue;
        }
        $name = substr($path, strlen('file/'));
        $entity = $this->fileNamed($name);
        if ($entity && isset($createdFiles[$entity->uuid()])) {
          // The importer copied it beside the new entity.
          $base->set($path, $published[$path]);
          $pending->delete($path);
          continue;
        }
        try {
          if (!$entity) {
            throw new \RuntimeException('no file entity of that name');
          }
          $bytes = $files[$path] ?? NULL;
          if ($bytes === NULL) {
            throw new \RuntimeException('the new bytes are missing');
          }
          $this->storeBinary($entity, $bytes);
          $base->set($path, $published[$path]);
          $pending->delete($path);
          $won["file:{$entity->uuid()}"] = TRUE;
        }
        catch (\Throwable $e) {
          $failed[$path] = TRUE;
          $warnings[] = "Could not import $path: {$e->getMessage()}";
        }
      }

      $this->fileSystem->deleteRecursive($temp);
    }
    finally {
      unset($transaction);
      $this->accountSwitcher->switchBack();
    }

    // A failed path keeps what it had, to be retried at the next boot.
    $next = $published;
    foreach (array_keys($failed) as $path) {
      if (array_key_exists($path, $stored)) {
        $next[$path] = $stored[$path];
      }
      else {
        unset($next[$path]);
      }
    }
    $store->deleteAll();
    $store->setMultiple($next);

    // The imports tracked themselves: keep the visitor's changes and the moved local file.
    $current = $changes->getAll();
    $kept = [];
    foreach ($snapshot as $key => $change) {
      if (!isset($won[$key])) {
        $kept[$key] = $change;
      }
    }
    foreach ($current as $key => $change) {
      if (str_starts_with($key, 'file:') && !isset($won[$key])) {
        $kept[$key] = $change;
      }
    }
    $changes->deleteAll();
    if ($kept) {
      $changes->setMultiple($kept);
    }

    $counts['failed'] = count($failed);
    return $counts + ['warnings' => $warnings];
  }

  /**
   * Deletes the entity a path names, or forgets a user.
   */
  protected function delete(string $path): void {
    [$type, $name] = explode('/', $path, 2);
    // Never delete an account: the next sign-in recreates it.
    if ($type === 'user') {
      return;
    }
    // A binary: the importer removes the file with its entity.
    if ($type === 'file' && !$this->isYaml($path)) {
      return;
    }
    $uuid = substr($name, 0, -4);
    $entity = $this->entityRepository->loadEntityByUuid($type, $uuid);
    if (!$entity) {
      return;
    }
    $this->transaction(function () use ($entity) {
      $entity->delete();
    });
  }

  /**
   * Writes the entity's field from the YAML onto the existing one.
   */
  protected function update(ContentEntityInterface $entity, array $data): void {
    $from = $this->toEntity($data);
    $default = $data['default'] ?? [];

    if ($entity instanceof UserInterface) {
      // Git may be public: nothing else of the account is in the file.
      $entity->set('name', $from->get('name')->value);
      $entity->set('status', $from->get('status')->value);
    }
    else {
      // Empty what git's file no longer has, or the export keeps the old value.
      $current = $this->exporter->export($entity)->data;
      foreach (array_diff(array_keys($current['default'] ?? []), array_keys($default)) as $field) {
        $entity->set($field, $field === 'path' ? $this->clearedPath($entity) : []);
      }
      foreach (array_keys($default) as $field) {
        $values = $from->get($field)->getValue();
        if ($field === 'path') {
          $values = $this->keepPathId($entity, $values);
        }
        $entity->set($field, $values);
      }
      $this->translations($entity, $from, $data, $current['translations'] ?? []);
    }

    $entity->setSyncing(TRUE);
    if ($entity->getEntityType()->isRevisionable()) {
      $entity->setNewRevision(TRUE);
      $type = $entity->getEntityType();
      if ($type instanceof ContentEntityTypeInterface && $type->hasRevisionMetadataKey('revision_log_message')) {
        $entity->set($type->getRevisionMetadataKey('revision_log_message'), 'Updated from git');
      }
    }
    $this->transaction(fn () => $entity->save());
  }

  /**
   * Creates the entity a YAML file describes.
   */
  protected function create(array $data, string $path, array $files, string $temp): ContentEntityInterface {
    $type = $data['_meta']['entity_type'];
    $uuid = $data['_meta']['uuid'];
    $dir = "$temp/create-$uuid";
    $this->fileSystem->prepareDirectory($dir, FileSystemInterface::CREATE_DIRECTORY);
    file_put_contents("$dir/$uuid.yml", Yaml::encode($data));

    if ($type === 'file') {
      $name = $data['default']['filename'][0]['value'] ?? basename($data['default']['uri'][0]['value'] ?? '');
      $bytes = $files["file/$name"] ?? NULL;
      if ($bytes === NULL) {
        throw new \RuntimeException("the binary file/$name is missing");
      }
      // Git keeps the name: move a local file of that name out of the way.
      foreach ($this->filesNamed($name) as $local) {
        if ($local->uuid() !== $uuid) {
          $this->moveLocalFile($local, $name);
        }
      }
      file_put_contents("$dir/$name", $bytes);
    }

    $account = $this->accountSwitcher->switchToAdministrator();
    try {
      $this->importer->importContent(new Finder($dir), Existing::Skip, $account);
      $entity = $this->entityRepository->loadEntityByUuid($type, $uuid);
      if (!$entity instanceof ContentEntityInterface) {
        throw new \RuntimeException('the import created no entity');
      }
      return $entity;
    }
    finally {
      $this->accountSwitcher->switchBack();
    }
  }

  /**
   * Moves a local file to a free name, and its crops with it.
   */
  protected function moveLocalFile(FileInterface $file, string $name): void {
    $dot = strrpos($name, '.');
    $stem = $dot === FALSE ? $name : substr($name, 0, $dot);
    $extension = substr($name, strlen($stem));
    $uri = $file->getFileUri();
    for ($i = 1; ; $i++) {
      $candidate = "{$stem}_$i$extension";
      $target = dirname($uri) . '/' . $candidate;
      if (!$this->filesNamed($candidate) && !file_exists($target)) {
        break;
      }
    }
    $this->fileSystem->move($uri, $target, FileExists::Error);
    $file->setFilename($candidate);
    $file->setFileUri($target);
    $file->setSyncing(TRUE);
    $this->transaction(fn () => $file->save());
    // The crop's URI is how it finds its image; its entity_id stays the same.
    foreach ($this->entityTypeManager->getStorage('crop')->loadByProperties(['uri' => $uri]) as $crop) {
      $crop->set('uri', $target);
      $crop->setSyncing(TRUE);
      $this->transaction(fn () => $crop->save());
    }
  }

  /**
   * Writes changed bytes over an existing file and drops its derivatives.
   */
  protected function storeBinary(FileInterface $file, string $bytes): void {
    $uri = $file->getFileUri();
    $this->fileSystem->saveData($bytes, $uri, FileExists::Replace);
    $file->setSyncing(TRUE);
    $this->transaction(fn () => $file->save());
    if (function_exists('image_path_flush')) {
      image_path_flush($uri);
    }
  }

  /**
   * Writes the changed YAML files into a directory, in Finder's dependency order.
   *
   * @return array
   *   The UUID order, the decoded data by path, and the directory.
   */
  protected function prepare(array $paths, array $files, array &$failed, array &$warnings): array {
    $temp = $this->fileSystem->getTempDirectory() . '/git_content_' . bin2hex(random_bytes(6));
    $this->fileSystem->prepareDirectory($temp, FileSystemInterface::CREATE_DIRECTORY);
    $decoded = [];
    foreach ($paths as $path) {
      $bytes = $files[$path] ?? NULL;
      if ($bytes === NULL) {
        $failed[$path] = TRUE;
        $warnings[] = "Could not import $path: the new file is missing";
        continue;
      }
      try {
        $data = Yaml::decode($bytes);
      }
      catch (\Throwable $e) {
        $failed[$path] = TRUE;
        $warnings[] = "Could not import $path: {$e->getMessage()}";
        continue;
      }
      $file = "$temp/$path";
      $this->fileSystem->prepareDirectory(dirname($file), FileSystemInterface::CREATE_DIRECTORY);
      file_put_contents($file, $bytes);
      $data['_meta']['path'] = $file;
      $decoded[$path] = $data;
    }
    try {
      $order = array_keys((new Finder($temp))->data);
    }
    catch (\Throwable $e) {
      $warnings[] = "Dependency order unavailable: {$e->getMessage()}";
      $order = [];
    }
    return [$order, $decoded, $temp];
  }

  /**
   * Sorts imports: users, files, crops, then the rest in Finder's order.
   */
  protected function sortImports(array $paths, array $decoded, array $order): array {
    $rank = array_flip($order);
    $category = fn (string $path): int => match ($decoded[$path]['_meta']['entity_type'] ?? '') {
      'user' => 0,
      'file' => 1,
      'crop' => 2,
      default => 3,
    };
    usort($paths, fn ($a, $b) => [$category($a), $rank[$decoded[$a]['_meta']['uuid']] ?? PHP_INT_MAX]
      <=> [$category($b), $rank[$decoded[$b]['_meta']['uuid']] ?? PHP_INT_MAX]);
    return $paths;
  }

  /**
   * Converts normalized data with core's private Importer::toEntity().
   */
  protected function toEntity(array $data): ContentEntityInterface {
    static $method, $property;
    $method ??= new \ReflectionMethod($this->importer, 'toEntity');
    $property ??= new \ReflectionProperty($this->importer, 'dependencies');
    // A previous failure may have left dependencies behind.
    $property->setValue($this->importer, NULL);
    return $method->invoke($this->importer, $data);
  }

  /**
   * Copies translations the YAML has, and removes the ones it lost.
   */
  protected function translations(
    ContentEntityInterface $entity,
    ContentEntityInterface $from,
    array $data,
    array $current,
  ): void {
    $translations = $data['translations'] ?? [];
    foreach (array_keys($entity->getTranslationLanguages(FALSE)) as $langcode) {
      if (!isset($translations[$langcode])) {
        $entity->removeTranslation($langcode);
      }
    }
    foreach (array_keys($translations) as $langcode) {
      $translation = $entity->hasTranslation($langcode)
        ? $entity->getTranslation($langcode)
        : $entity->addTranslation($langcode, $entity->toArray());
      $source = $from->getTranslation($langcode);
      foreach (array_diff(array_keys($current[$langcode] ?? []), array_keys($translations[$langcode])) as $field) {
        $translation->set($field, []);
      }
      foreach (array_keys($translations[$langcode]) as $field) {
        $translation->set($field, $source->get($field)->getValue());
      }
    }
  }

  /**
   * Keeps the path alias's ID, so an update doesn't create a second alias.
   */
  protected function keepPathId(ContentEntityInterface $entity, array $values): array {
    $pid = $entity->get('path')->getValue()[0]['pid'] ?? NULL;
    if (!$pid) {
      return $values;
    }
    foreach ($values as &$value) {
      $value['pid'] = $pid;
    }
    return $values;
  }

  /**
   * An emptied path field that still deletes its alias.
   */
  protected function clearedPath(ContentEntityInterface $entity): array {
    $old = $entity->get('path')->getValue()[0] ?? [];
    return isset($old['pid']) ? [['pid' => $old['pid'], 'alias' => NULL, 'langcode' => $old['langcode'] ?? NULL]] : [];
  }

  /**
   * Runs one entity's change as a nested transaction.
   */
  protected function transaction(callable $change): void {
    $transaction = $this->database->startTransaction();
    try {
      $change();
    }
    catch (\Throwable $e) {
      $transaction->rollBack();
      throw $e;
    }
    unset($transaction);
  }

  /**
   * Whether a path is an entity's YAML file.
   */
  protected function isYaml(string $path): bool {
    return (bool) preg_match('~^[a-z_]+/[0-9a-f-]{36}\.yml$~i', $path);
  }

  /**
   * Whether a path is a binary.
   */
  protected function isBinary(string $path): bool {
    return str_starts_with($path, 'file/') && !$this->isYaml($path);
  }

  /**
   * Where a path belongs in the deletion order.
   */
  protected function deleteRank(string $path): int {
    $type = explode('/', $path, 2)[0];
    $rank = array_search($type, self::DELETE_ORDER, TRUE);
    return $rank === FALSE ? count(self::DELETE_ORDER) : $rank;
  }

  /**
   * The tracked file entity with a name.
   */
  protected function fileNamed(string $name): ?FileInterface {
    $files = $this->filesNamed($name);
    return reset($files) ?: NULL;
  }

  /**
   * The tracked file entities with a name.
   *
   * @return \Drupal\file\FileInterface[]
   *   The file entities.
   */
  protected function filesNamed(string $name): array {
    return array_filter(
      $this->entityTypeManager->getStorage('file')->loadByProperties(['filename' => $name]),
      Exporter::isTracked(...),
    );
  }

}
