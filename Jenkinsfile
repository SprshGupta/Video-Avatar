pipeline {
    agent any
    stages {
        stage("Checkout Code") {
            steps {
                script {
                    echo "Starting code checkout..."
                    checkout scm
                    echo "Code checkout completed."

                    env.BACKEND_CHANGED = "true"
                    env.FRONTEND_CHANGED = "true"
                    env.ROOT_CONFIG_CHANGED = "true"

                    try {
                        def backendStatus = sh(script: "git diff --name-only HEAD~1 HEAD | grep -q '^backend/'", returnStatus: true)
                        env.BACKEND_CHANGED = (backendStatus == 0) ? "true" : "false"

                        def frontendStatus = sh(script: "git diff --name-only HEAD~1 HEAD | grep -q '^frontend/'", returnStatus: true)
                        env.FRONTEND_CHANGED = (frontendStatus == 0) ? "true" : "false"

                        def rootStatus = sh(script: "git diff --name-only HEAD~1 HEAD | grep -E '^(deployment.yml|ingress.yml)'", returnStatus: true)
                        env.ROOT_CONFIG_CHANGED = (rootStatus == 0) ? "true" : "false"

                        def jenkinsStatus = sh(script: "git diff --name-only HEAD~1 HEAD | grep -q '^Jenkinsfile'", returnStatus: true)
                        if (jenkinsStatus == 0) {
                            env.ROOT_CONFIG_CHANGED = "true"
                        }

                        echo "Detection Results -> Backend: ${env.BACKEND_CHANGED}, Frontend: ${env.FRONTEND_CHANGED}, Root/Config: ${env.ROOT_CONFIG_CHANGED}"
                    } catch (e) {
                        echo "Error detecting changes: ${e.message}. Falling back to full build."
                    }
                }
            }
        }
        stage("Build & Push Backend") {
            when {
                expression { return env.BACKEND_CHANGED == "true" || env.ROOT_CONFIG_CHANGED == "true" }
            }
            steps {
                script {
                    sh """
                        echo "Logging in to AWS ECR..."
                        aws ecr get-login-password --region "ap-south-1" | docker login --username AWS --password-stdin "390844737706.dkr.ecr.ap-south-1.amazonaws.com"

                        cd backend
                        echo "Building Backend Docker image..."
                        docker build --platform linux/amd64 -t 390844737706.dkr.ecr.ap-south-1.amazonaws.com/pingz.ai:snapkyc-backend .

                        echo "Pushing Backend Docker image..."
                        docker push 390844737706.dkr.ecr.ap-south-1.amazonaws.com/pingz.ai:snapkyc-backend
                    """
                }
            }
        }
        stage("Build & Push Frontend") {
            when {
                expression { return env.FRONTEND_CHANGED == "true" || env.ROOT_CONFIG_CHANGED == "true" }
            }
            steps {
                script {
                    sh """
                        echo "Logging in to AWS ECR..."
                        aws ecr get-login-password --region "ap-south-1" | docker login --username AWS --password-stdin "390844737706.dkr.ecr.ap-south-1.amazonaws.com"

                        cd frontend
                        echo "Building Frontend Docker image..."
                        docker build --platform linux/amd64 \
                            --build-arg NEXT_PUBLIC_API_BASE_URL=https://snapkyc.whilter.ai \
                            -t 390844737706.dkr.ecr.ap-south-1.amazonaws.com/pingz.ai:snapkyc-frontend .

                        echo "Pushing Frontend Docker image..."
                        docker push 390844737706.dkr.ecr.ap-south-1.amazonaws.com/pingz.ai:snapkyc-frontend
                    """
                }
            }
        }
        stage("Deploy") {
            steps {
                script {
                    sh "kubectl apply -f ./deployment.yml"
                    sh "kubectl apply -f ./ingress.yml"

                    if (env.FRONTEND_CHANGED == "true" || env.ROOT_CONFIG_CHANGED == "true") {
                        echo "Restarting Frontend..."
                        sh "kubectl rollout restart deployment snapkyc-frontend -n snapkyc"
                    }
                    if (env.BACKEND_CHANGED == "true" || env.ROOT_CONFIG_CHANGED == "true") {
                        echo "Restarting Backend..."
                        sh "kubectl rollout restart deployment snapkyc-backend -n snapkyc"
                    }
                }
            }
        }
    }
}
