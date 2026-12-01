<?php

namespace Drupal\git_content\EventSubscriber;

use Drupal\Core\Entity\EntityTypeManagerInterface;
use Drupal\Core\File\Event\FileUploadSanitizeNameEvent;
use Drupal\system\EventSubscriber\SecurityFileUploadEventSubscriber;
use Symfony\Component\EventDispatcher\EventSubscriberInterface;

/**
 * Gives an upload a name no other file has, whatever its directory.
 *
 * The content export puts all binaries into one directory, by name.
 */
class FileNameSubscriber implements EventSubscriberInterface {

  /**
   * Constructs the subscriber.
   */
  public function __construct(
    protected EntityTypeManagerInterface $entityTypeManager,
    protected SecurityFileUploadEventSubscriber $security,
  ) {}

  /**
   * Adds a number before the extension while the name is taken.
   */
  public function makeUnique(FileUploadSanitizeNameEvent $event): void {
    // Core's security rules run last and can rename too, e.g. my.photo.jpg to
    // my.photo_.jpg: apply them first. Their second run changes nothing.
    $this->security->sanitizeName($event);

    $filename = $event->getFilename();
    $dot = strrpos($filename, '.');
    $stem = $dot === FALSE ? $filename : substr($filename, 0, $dot);
    $extension = substr($filename, strlen($stem));
    $files = $this->entityTypeManager->getStorage('file');
    for ($i = 0; $files->loadByProperties(['filename' => $filename]); $i++) {
      $filename = "{$stem}_$i$extension";
    }
    $event->setFilename($filename);
  }

  /**
   * {@inheritdoc}
   */
  public static function getSubscribedEvents(): array {
    // After the file module's transliteration; core's security rules come last.
    return [FileUploadSanitizeNameEvent::class => ['makeUnique', -1000]];
  }

}
