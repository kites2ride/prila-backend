pipeline {
  agent any

  environment {
    COMPOSE_DIR = '/opt/prila'
    SERVICE = 'backend'
    IMAGE = 'prila-backend'
  }

  stages {
    stage('Pull') {
      steps {
        checkout scm
        sh 'git fetch origin main && git checkout main && git pull --ff-only origin main'
      }
    }

    stage('Build') {
      steps {
        script {
          // Built under its own tag, so a failed build leaves :latest and :previous exactly as they were.
          sh "docker build -t ${IMAGE}:candidate ."
          // The build worked. Remember both tags, then move them; post { failure } puts them back if we stop before Deploy.
          env.OLD_LATEST_ID = sh(script: "docker images -q --no-trunc ${IMAGE}:latest", returnStdout: true).trim()
          env.OLD_PREVIOUS_ID = sh(script: "docker images -q --no-trunc ${IMAGE}:previous", returnStdout: true).trim()
          env.TAGS_MOVED = 'true'
          if (env.OLD_LATEST_ID) {
            sh "docker tag ${IMAGE}:latest ${IMAGE}:previous"
          }
          sh """
            docker tag ${IMAGE}:candidate ${IMAGE}:latest
            docker rmi ${IMAGE}:candidate || true
          """
        }
      }
    }

    stage('Config check') {
      steps {
        // Validates /opt/prila/.env (as compose resolves it, incl. $$ escaping) against the NEW image.
        // One-off container: the running backend is untouched. Prints variable names only, never values.
        dir("${COMPOSE_DIR}") {
          sh "docker compose run --rm -T --no-deps --entrypoint node ${SERVICE} dist/scripts/check-env.js"
        }
      }
    }

    stage('Deploy') {
      steps {
        script { env.DEPLOYED = 'true' }
        dir("${COMPOSE_DIR}") {
          sh "docker compose up -d --no-deps --force-recreate ${SERVICE}"
        }
      }
    }

    stage('Health') {
      steps {
        script {
          def ok = false
          for (int i = 0; i < 30; i++) {
            def code = sh(
              script: 'curl -sf -o /dev/null -w "%{http_code}" http://backend:4000/api/v1/health || true',
              returnStdout: true
            ).trim()
            if (code == '200') {
              ok = true
              break
            }
            sleep 2
          }
          if (!ok) {
            // Show why the container isn't answering (startup errors) before rollback replaces it.
            sh 'docker ps -a --filter name=prila-backend --format "{{.Names}} {{.Status}}" || true'
            sh 'docker logs --tail 80 prila-backend-1 2>&1 || true'
            error('Backend health check failed')
          }
        }
      }
    }
  }

  post {
    failure {
      script {
        if (env.DEPLOYED == 'true') {
          echo 'Deploy or Health failed — rolling back to previous image'
          sh """
            if docker image inspect ${IMAGE}:previous >/dev/null 2>&1; then
              docker tag ${IMAGE}:previous ${IMAGE}:latest
              cd ${COMPOSE_DIR} && docker compose up -d --no-deps --force-recreate ${SERVICE}
            else
              echo 'No previous image available for rollback'
            fi
          """
          return
        }
        // Failed before the swap: the old container is still running, so never touch containers here.
        if (env.TAGS_MOVED == 'true') {
          echo 'Failed before deploy — running container untouched, restoring the image tags'
          if (env.OLD_LATEST_ID) {
            sh "docker tag ${env.OLD_LATEST_ID} ${IMAGE}:latest"
          }
          if (env.OLD_PREVIOUS_ID) {
            sh "docker tag ${env.OLD_PREVIOUS_ID} ${IMAGE}:previous || true"
          }
          return
        }
        echo 'Failed before any image tag changed — running container and image tags untouched'
      }
    }
  }
}
