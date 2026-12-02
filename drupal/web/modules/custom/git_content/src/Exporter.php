<?php

namespace Drupal\git_content;

use Drupal\Core\Database\Connection;
use Drupal\Core\DefaultContent\Exporter as CoreExporter;
use Drupal\Core\Entity\ContentEntityInterface;
use Drupal\Core\Entity\EntityInterface;
use Drupal\Core\Entity\EntityPublishedInterface;
use Drupal\Core\Entity\EntityRepositoryInterface;
use Drupal\Core\Entity\EntityTypeManagerInterface;
use Drupal\Core\File\FileExists;
use Drupal\Core\File\FileSystemInterface;
use Drupal\Core\KeyValueStore\KeyValueFactoryInterface;
use Drupal\file\FileInterface;
use Symfony\Component\Finder\Finder;

/**
 * Exports content as the files of drupal/content, and keeps what git holds.
 *
 * Paths are relative to that directory: <type>/<uuid>.yml, and the binaries of
 * file entities as <type>/<file name>.
 */
class Exporter {

  /**
   * The entity types that are tracked and exported, besides referenced users.
   */
  const TYPES = ['canvas_page', 'node', 'media', 'file', 'crop', 'menu_link_content', 'taxonomy_term', 'redirect'];

  /**
   * Key-value collection of unsaved changes, keyed by <type>:<uuid>.
   */
  const CHANGES = 'git_content.changes';

  /**
   * Key-value collection of the git blob SHA each path has in git.
   */
  const BASE = 'git_content.base';

  /**
   * Constructs the exporter.
   */
  public function __construct(
    protected CoreExporter $exporter,
    protected EntityTypeManagerInterface $entityTypeManager,
    protected EntityRepositoryInterface $entityRepository,
    protected KeyValueFactoryInterface $keyValue,
    protected FileSystemInterface $fileSystem,
    protected Connection $database,
  ) {}

  /**
   * Whether an entity belongs in git.
   */
  public static function isTracked(EntityInterface $entity): bool {
    if (!in_array($entity->getEntityTypeId(), self::TYPES, TRUE)) {
      return FALSE;
    }
    $uri = match ($entity->getEntityTypeId()) {
      'file' => $entity->getFileUri(),
      'crop' => $entity->get('uri')->value,
      default => '',
    };
    // Drupal generates the media icons itself.
    return !str_starts_with((string) $uri, 'public://media-icons/');
  }

  /**
   * The name core's export gives a file's binary.
   */
  public static function fileName(FileInterface $file): string {
    return $file->getFilename() ?? basename($file->getFileUri());
  }

  /**
   * Writes all content to a directory, replacing it.
   *
   * @return string[]
   *   Warnings.
   *
   * @throws \RuntimeException
   *   If file names don't allow an export. The directory is then untouched.
   */
  public function exportAll(string $dir): array {
    $entities = [];
    foreach (self::TYPES as $type) {
      if ($this->entityTypeManager->hasDefinition($type)) {
        array_push($entities, ...array_values($this->entityTypeManager->getStorage($type)->loadMultiple()));
      }
    }
    [$files, $warnings] = $this->export(array_filter($entities, self::isTracked(...)));

    $this->fileSystem->deleteRecursive($dir);
    foreach ($files as $path => $file) {
      $directory = dirname("$dir/$path");
      $this->fileSystem->prepareDirectory($directory, FileSystemInterface::CREATE_DIRECTORY | FileSystemInterface::MODIFY_PERMISSIONS);
      if (isset($file['source'])) {
        $this->fileSystem->copy($file['source'], "$dir/$path", FileExists::Replace);
      }
      // A file missing from the export would be deleted by the next commit.
      elseif (file_put_contents("$dir/$path", $file['data']) === FALSE) {
        throw new \RuntimeException("Cannot write $dir/$path.");
      }
    }
    return $warnings;
  }

  /**
   * The files of changed entities and their references that differ from git.
   *
   * @return array
   *   - files: path, base (the SHA in git, or NULL), content (base64, or NULL
   *     to delete), label, type and draft.
   *   - tracked: change tokens by key, to pass to saved().
   *   - warnings: strings.
   */
  public function changes(): array {
    // Read before exporting: a save made meanwhile gets a new token.
    $changes = $this->keyValue->get(self::CHANGES)->getAll();
    $entities = $deleted = [];
    foreach ($changes as $change) {
      $info = ['label' => $change['label'], 'type' => $change['type'], 'draft' => FALSE];
      $entity = $this->entityRepository->loadEntityByUuid($change['type'], $change['uuid']);
      if ($entity) {
        $entities[] = $entity;
      }
      else {
        $deleted["{$change['type']}/{$change['uuid']}.yml"] = $info;
      }
      // Binaries of deleted and renamed files.
      foreach ($change['names'] ?? [] as $name) {
        $used = array_map(self::fileName(...), $this->filesNamed($name));
        if (!in_array($name, $used, TRUE)) {
          $deleted["{$change['type']}/$name"] = ['label' => $name] + $info;
        }
      }
    }
    [$exports, $warnings] = $this->export($entities);

    $base = $this->keyValue->get(self::BASE)->getAll();
    $files = [];
    foreach ($exports as $path => $file) {
      $data = $file['data'] ?? file_get_contents($file['source']);
      // Saved, it would empty the file in git.
      if ($data === FALSE) {
        throw new \RuntimeException("Cannot read {$file['source']}.");
      }
      if (self::blobSha($data) !== ($base[$path] ?? NULL)) {
        $files[] = [
          'path' => $path,
          'base' => $base[$path] ?? NULL,
          'content' => base64_encode($data),
          'label' => $file['label'],
          'type' => $file['type'],
          'draft' => $file['draft'],
        ];
      }
    }
    foreach (array_diff_key($deleted, $exports) as $path => $info) {
      if (isset($base[$path])) {
        $files[] = ['path' => $path, 'base' => $base[$path], 'content' => NULL] + $info;
      }
    }

    return [
      'files' => $files,
      'tracked' => array_map(fn (array $change) => $change['token'], $changes),
      'warnings' => $warnings,
    ];
  }

  /**
   * Records that changes are now in git.
   *
   * @param array<string, string|null> $files
   *   The new git blob SHA by path, NULL for a deleted file.
   * @param array<string, string> $tracked
   *   The tokens changes() returned.
   */
  public function saved(array $files, array $tracked): void {
    // Atomic: a save can't slip between reading a token and removing its entry.
    $transaction = $this->database->startTransaction();
    $base = $this->keyValue->get(self::BASE);
    $pending = $this->keyValue->get(Sync::PENDING);
    foreach ($files as $path => $sha) {
      $sha === NULL ? $base->delete($path) : $base->set($path, $sha);
      // The site publishes it later; until then this save is what we keep.
      $saved = (array) ($pending->get($path) ?? []);
      $saved[] = $sha;
      $pending->set($path, array_values(array_unique($saved, SORT_REGULAR)));
    }
    $changes = $this->keyValue->get(self::CHANGES);
    foreach ($tracked as $key => $token) {
      // Saved again since: stays unsaved.
      if (($changes->get($key)['token'] ?? NULL) === $token) {
        $changes->delete($key);
      }
    }
  }

  /**
   * Takes a content directory as what git holds, with no unsaved changes.
   */
  public function setBaseline(string $dir): void {
    $shas = [];
    // An export of a site without content leaves no directory.
    foreach (is_dir($dir) ? Finder::create()->files()->in($dir) : [] as $file) {
      $shas[$file->getRelativePathname()] = self::blobSha($file->getContents());
    }
    $base = $this->keyValue->get(self::BASE);
    $base->deleteAll();
    $base->setMultiple($shas);
    // The image was built from this: the site has published all of it.
    $published = $this->keyValue->get(Sync::PUBLISHED);
    $published->deleteAll();
    $published->setMultiple($shas);
    $this->keyValue->get(Sync::PENDING)->deleteAll();
    $this->keyValue->get(self::CHANGES)->deleteAll();
  }

  /**
   * Exports entities and their references, as exportWithDependencies() does.
   *
   * @param \Drupal\Core\Entity\ContentEntityInterface[] $queue
   *   The entities to start from.
   *
   * @return array
   *   The files by path, each with label, type, draft and either data (YAML) or
   *   source (the URI of a binary), and the warnings.
   */
  protected function export(array $queue): array {
    $files = $warnings = $done = [];
    while ($queue) {
      $entity = array_shift($queue);
      if (isset($done[$entity->uuid()])) {
        continue;
      }
      $done[$entity->uuid()] = TRUE;
      if ($entity instanceof FileInterface) {
        $this->checkFileName($entity);
      }

      $result = $this->exporter->export($entity);
      $type = $entity->getEntityTypeId();
      $info = [
        'label' => (string) $entity->label(),
        'type' => $type,
        'draft' => $entity instanceof EntityPublishedInterface && !$entity->isPublished(),
      ];
      $files["$type/{$entity->uuid()}.yml"] = $info + ['data' => (string) $result];
      foreach ($result->metadata->getAttachments() as $uri => $name) {
        $files["$type/$name"] = ['label' => $name] + $info + ['source' => $uri];
      }

      foreach ($result->metadata->getDependencies() as [$dependency_type, $uuid]) {
        $dependency = $this->entityRepository->loadEntityByUuid($dependency_type, $uuid);
        if (!$dependency instanceof ContentEntityInterface) {
          continue;
        }
        if ($dependency_type === 'user') {
          // Users 0 and 1 exist on every install.
          if ($dependency->id() > 1) {
            $queue[] = $dependency;
          }
        }
        elseif (self::isTracked($dependency)) {
          $queue[] = $dependency;
        }
        elseif (!in_array($dependency_type, self::TYPES, TRUE)) {
          $warnings[] = "Not exported: $dependency_type $uuid, referenced by $type {$entity->uuid()}.";
        }
      }
    }
    return [$files, $warnings];
  }

  /**
   * Refuses a file whose binary would get lost or overwrite another one.
   *
   * Core names a binary after the file, all in one directory, and the import
   * looks for the name in its URI.
   */
  protected function checkFileName(FileInterface $file): void {
    $name = self::fileName($file);
    if ($name !== basename($file->getFileUri())) {
      throw new \RuntimeException("Cannot export: the file named '$name' is stored as {$file->getFileUri()}. Both names must match.");
    }
    foreach ($this->filesNamed($name) as $other) {
      if ($other->id() !== $file->id()) {
        throw new \RuntimeException("Cannot export: {$file->getFileUri()} and {$other->getFileUri()} share a file name, and one would overwrite the other.");
      }
    }
  }

  /**
   * The tracked file entities with a name, in any letter case.
   *
   * @return \Drupal\file\FileInterface[]
   *   The file entities.
   */
  protected function filesNamed(string $name): array {
    return array_filter($this->entityTypeManager->getStorage('file')->loadByProperties(['filename' => $name]), self::isTracked(...));
  }

  /**
   * The SHA git gives a file with this content.
   */
  protected static function blobSha(string $data): string {
    return sha1('blob ' . strlen($data) . "\0$data");
  }

}
